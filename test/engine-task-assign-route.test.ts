// POST /api/tasks/:id/assign: the owner changes who has a task, with Undo; plain errors; the owner's task is not claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Words } from '../shared/api.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { claimWork } from '../server/engine/claim.ts';
import { NOT_ON_PROJECT, TASK_ENDED, CHOOSE_WHO } from '../server/routes/task-assign.ts';
import { NO_SUCH_TASK } from '../server/routes/tasks.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const both = (w: Words, what: string) => { assert.ok(w.tech.trim(), `${what}: no technical wording`); assert.ok(w.plain.trim(), `${what}: no plain wording`); };

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5 });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('pe1','p1','engineer','Ada')").run();
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',0)").run(m.machine_id);
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('px','p2','engineer','Xi')").run();
  const assign = (to: unknown, id = 'N-1') => s.call('POST', `/api/tasks/${id}/assign`, { to });
  const detail = async (): Promise<TaskDetail> => (await s.call('GET', '/api/tasks/N-1')).json;
  const row = () => one<any>(s.db, "SELECT assign_mode, assignee_person_id, assignee_owner, assign_reason_code, assign_reason_tech, assign_reason_plain FROM tasks WHERE id='N-1'");
  return { ...s, assign, detail, row, m };
}

test('the owner takes it: the loop leaves it alone, in both wordings', async (t) => {
  const s = await server(t);
  const before = s.row();
  const r = await s.assign('owner');
  assert.equal(r.status, 200);
  assert.ok(r.json.changeId);
  assert.equal(r.json.note.code, 'assign_owner'); both(r.json.note, 'note');
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.equal(s.row().assignee_owner, 1);
  const d = await s.detail();
  assert.equal(d.assigned, 'owner');
  assert.match(d.reason.plain, /yourself/);
  const u = await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.equal(u.status, 200);
  assert.deepEqual({ ...s.row() }, { ...before });
  assert.equal((await s.detail()).assigned, 'auto');
});

test('a chosen person: manual, with the reason in both wordings, and Undo', async (t) => {
  const s = await server(t);
  const before = s.row();
  const r = await s.assign('pe1');
  assert.equal(r.status, 200);
  assert.equal(r.json.note.code, 'assign_manual'); both(r.json.note, 'note');
  const row = s.row();
  assert.equal(row.assign_mode, 'manual'); assert.equal(row.assignee_person_id, 'pe1'); assert.equal(row.assignee_owner, 0);
  assert.equal(row.assign_reason_code, 'assign_manual');
  assert.match(row.assign_reason_tech, /Ada/);
  const d = await s.detail();
  assert.equal(d.assigned, 'pe1'); assert.equal(d.reason.plain, 'You chose who does this.');
  await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.deepEqual({ ...s.row() }, { ...before });
  assert.equal((await s.detail()).assigned, 'auto');
});

test('automatic again: the choice and the reason are cleared, and Undo brings a person back', async (t) => {
  const s = await server(t);
  await s.assign('pe1');
  const chosen = s.row();
  const r = await s.assign('auto');
  assert.equal(r.status, 200);
  assert.equal(r.json.note.code, 'assign_auto'); both(r.json.note, 'note');
  assert.deepEqual({ ...s.row() }, { assign_mode: 'auto', assignee_person_id: null, assignee_owner: 0, assign_reason_code: null, assign_reason_tech: null, assign_reason_plain: null });
  const d = await s.detail();
  assert.equal(d.assigned, 'auto'); assert.match(d.reason.plain, /lead picks/);
  await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.deepEqual({ ...s.row() }, { ...chosen });
  assert.equal((await s.detail()).assigned, 'pe1');
});

test('from the owner to a person clears the owner; from a person to the owner Undo restores the person', async (t) => {
  const s = await server(t);
  await s.assign('owner');
  const toPerson = await s.assign('pe1');
  assert.equal(s.row().assignee_owner, 0);
  assert.equal((await s.detail()).assigned, 'pe1');
  const toOwner = await s.assign('owner');
  const u = await s.call('POST', `/api/undo/${toOwner.json.changeId}`);
  assert.equal(u.status, 200);
  assert.equal((await s.detail()).assigned, 'pe1');
  assert.ok(toPerson.json.changeId);
});

test('the same choice twice changes nothing and gives no change id', async (t) => {
  const s = await server(t);
  for (const to of ['pe1', 'owner', 'auto']) {
    if (to !== 'auto') assert.ok((await s.assign(to)).json.changeId);
    const lines = one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
    const again = await s.assign(to);
    assert.equal(again.status, 200);
    assert.equal(again.json.changeId, null);
    both(again.json.note, 'note');
    assert.equal(again.headers.get('x-change-id'), null);
    assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n, lines);
    if (to === 'owner') await s.assign('auto');
  }
});

test('a change tells the open screens', async (t) => {
  const s = await server(t);
  const topics = () => s.hub.since(0).map((e: any) => e.topic ?? e.message?.topic);
  const n = topics().filter((x) => x === 'tasks').length;
  await s.assign('owner');
  assert.equal(topics().filter((x) => x === 'tasks').length, n + 1);
  await s.assign('owner'); // nothing changed: nothing to tell
  assert.equal(topics().filter((x) => x === 'tasks').length, n + 1);
});

test('every error is plain and changes nothing', async (t) => {
  const s = await server(t);
  const before = s.row();
  const missing = await s.assign('auto', 'N-999');
  assert.equal(missing.status, 404); assert.equal(missing.json.error, NO_SUCH_TASK);
  for (const to of [undefined, null, 7, '', ' ', 'nobody', ['pe1']]) {
    const r = await s.assign(to);
    assert.equal(r.status, 400, JSON.stringify(to)); assert.equal(r.json.error, CHOOSE_WHO);
  }
  const bad = await s.call('POST', '/api/tasks/N-1/assign', [1]);
  assert.equal(bad.status, 400);
  const other = await s.assign('px');
  assert.equal(other.status, 409); assert.equal(other.json.error, NOT_ON_PROJECT);
  s.db.prepare("UPDATE people SET working=0 WHERE id='pe1'").run();
  assert.equal((await s.assign('pe1')).status, 409);
  for (const stage of ['merged', 'dropped']) {
    s.db.prepare('UPDATE tasks SET stage=? WHERE id=?').run(stage, 'N-1');
    const r = await s.assign('owner');
    assert.equal(r.status, 409); assert.equal(r.json.error, TASK_ENDED);
  }
  assert.deepEqual({ ...s.row() }, { ...before });
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM changes WHERE table_name='task_assignee'").n, 0);
});

test('it needs a login', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.call('POST', '/api/tasks/N-1/assign', { to: 'owner' });
  assert.equal(r.status, 401);
});

test('a task given to the owner is not claimed by a runner, and is again once given back', async (t) => {
  const s = await server(t);
  const ctx = makeCtx(s.db, clock());
  const claim = () => claimWork(ctx, s.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  await s.assign('owner');
  assert.equal(claim(), null);
  assert.equal(one<any>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  await s.assign('pe1');
  const job = claim();
  assert.ok(job);
  assert.equal(one<any>(s.db, "SELECT assignee_person_id FROM tasks WHERE id='N-1'").assignee_person_id, 'pe1');
});
