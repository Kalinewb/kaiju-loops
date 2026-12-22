// GET /api/tasks/:id: the shape a card's detail is given, both wordings, attempts oldest first, and a plain 404.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Words } from '../shared/api.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { NO_SUCH_TASK } from '../server/routes/tasks.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const both = (w: Words, what: string) => { assert.ok(w.tech.trim(), `${what}: no technical wording`); assert.ok(w.plain.trim(), `${what}: no plain wording`); };

async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => T0 + 30 * MIN } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  const read = async (id: string) => s.call('GET', `/api/tasks/${id}`);
  return { ...s, read };
}

test('it needs a login', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.call('GET', '/api/tasks/N-1');
  assert.equal(r.status, 401);
});

test('an unknown id is a plain 404', async (t) => {
  const s = await server(t);
  const r = await s.read('N-999');
  assert.equal(r.status, 404);
  assert.equal(r.json.error, NO_SUCH_TASK);
});

test('a task that nobody has yet: its shape, status and reason in both wordings', async (t) => {
  const s = await server(t);
  const r = await s.read('N-1');
  assert.equal(r.status, 200);
  const d: TaskDetail = r.json;
  assert.equal(d.id, 'N-1');
  assert.equal(d.stage, 'ready');
  assert.equal(d.priority, 'medium');
  assert.equal(d.title, 'Task N-1');
  assert.equal(d.projectName, 'Notch');
  assert.deepEqual(d.attempts, []);
  assert.equal(d.assigned, 'auto');
  assert.equal(d.problem, undefined);
  both(d.status, 'status'); both(d.reason, 'reason');
  assert.deepEqual(d.assignees.map((a) => a.value).filter((v) => v === 'auto' || v === 'owner'), ['auto', 'owner']);
  for (const a of d.assignees) both(a.label, `assignee ${a.value}`);
});

test('attempts come oldest first, each in both wordings, and no failure is invented', async (t) => {
  const s = await server(t);
  const add = (n: number, outcome: string | null, fail: [string, string, string] | null) =>
    s.db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, fail_code, fail_tech, fail_plain) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(`a${n}`, 'N-1', n, T0 + n, outcome ? T0 + n * 2 : null, outcome, ...(fail ?? [null, null, null]));
  // Inserted out of order on purpose.
  add(2, 'review_blocked', null);
  add(1, 'checks_failed', ['checks_failed', 'Attempt 1 failed: ./t.sh (exit 1)', 'The tests did not pass.']);
  add(3, null, null);
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  const d: TaskDetail = (await s.read('N-1')).json;
  assert.deepEqual(d.attempts.map((a) => a.n), [1, 2, 3]);
  for (const a of d.attempts) both(a.text, `attempt ${a.n}`);
  assert.equal(d.attempts[0]!.text.plain, 'The tests did not pass.');
  assert.match(d.attempts[1]!.text.tech, /review blocked/);
  assert.match(d.attempts[2]!.text.plain, /being worked on/);
  // The last try that ended recorded nothing, so there is no problem line; the first one's failure shows in its attempt.
  assert.equal(d.problem, undefined);
  both(d.status, 'status');
});

test('who has it: the owner, or a person the owner chose, with the reason', async (t) => {
  const s = await server(t);
  s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('pe1','p1','engineer','Ada')").run();
  s.db.prepare("UPDATE tasks SET assign_mode='manual', assignee_person_id='pe1', assign_reason_code='assign_manual', assign_reason_tech='assigned by the owner to Ada', assign_reason_plain='You chose who does this.' WHERE id='N-1'").run();
  let d: TaskDetail = (await s.read('N-1')).json;
  assert.equal(d.assigned, 'pe1');
  assert.ok(d.assignees.some((a) => a.value === 'pe1' && a.label.plain === 'Ada · Standard'));
  assert.equal(d.reason.plain, 'You chose who does this.');
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-1'").run();
  d = (await s.read('N-1')).json;
  assert.equal(d.assigned, 'owner');
  assert.match(d.reason.plain, /yourself/);
  assert.match(d.status.plain, /yourself/);
});

test('a merged task and a held one say so', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'merged' }); addTask(s.db, 'N-3', 3, { stage: 'held' });
  const merged: TaskDetail = (await s.read('N-2')).json;
  assert.equal(merged.status.plain, 'Now part of the project.');
  const held: TaskDetail = (await s.read('N-3')).json;
  both(held.status, 'held');
});
