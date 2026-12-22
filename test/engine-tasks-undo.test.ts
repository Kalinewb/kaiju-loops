// Undo for the tasks table: the product manager's and the lead's whole-row lines, the pin line, and a made task.
// One handler (server/engine/task-undo.ts) serves all three; these tests use the real app, so they use the real wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import { UNDO_CHANGED_SINCE, record, undo, undoableTopic } from '../server/changes.ts';
import { setPhase } from '../server/engine/apply.ts';
import { applyLead } from '../server/engine/roles/lead.ts';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { WAITING_PM } from '../server/engine/waiting.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const ANSWER = {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high',
  priority_reason: 'It serves the first goal.',
  checks: [{ cmd: 'node --test test/battery.test.ts', expect: 'exit0' }],
  files: ['web/src/battery.tsx'],
};
const upd = (id: string, more: object = {}) => ({ id, why: 'Because of the goals.', ...more });

/** Project N with N-1 and N-3 ready and N-2 in triage, waiting for the product manager the way a new task does. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  seedProject(s.db, joinMachine(s.db).machine_id);
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  addTask(s.db, 'N-3', 3);
  setPhase(s.db, { id: 'N-2', project_id: 'p1' }, WAITING_PM, c.now);
  c.tick(5000);
  const row = (id: string) => ({ ...one<any>(s.db, 'SELECT * FROM tasks WHERE id=?', id) });
  const deps = (id: string) => all<{ dep_id: string }>(s.db, 'SELECT dep_id FROM task_deps WHERE task_id=? ORDER BY dep_id', id).map((r) => r.dep_id);
  const open = (id: string) => all<any>(s.db, 'SELECT phase, cause_code, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id).map((p) => ({ ...p }));
  const everything = () => ['tasks', 'task_deps', 'phases', 'questions', 'events', 'changes'].map((t) => all(s.db, `SELECT * FROM ${t} ORDER BY 1, 2`).map((r) => ({ ...r })));
  return { s, c, ctx, row, deps, open, everything };
}

const refusal = (status: number, message: string | RegExp) => (e: any) => {
  assert.equal(e.status, status);
  if (typeof message === 'string') assert.equal(e.message, message); else assert.match(e.message, message);
  return true;
};

test('Undo of the product manager\'s answer puts the task, its wait and its stage back, and a second Undo does it again', (t) => {
  const w = world(); t.after(w.s.close);
  const before = w.row('N-2');
  const r = applyTriage(w.ctx, 'N-2', ANSWER);
  assert.ok(r.ok);
  const after = w.row('N-2');
  assert.equal(after.stage, 'ready');
  assert.deepEqual(w.open('N-2').map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_start']]);

  const undone = undo(w.s.db, r.changeId);
  assert.equal(undone.table, 'tasks');
  assert.deepEqual(w.row('N-2'), before, 'every column is back, also those the answer filled in');
  assert.deepEqual(w.open('N-2').map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_pm']], 'in triage it waits for the product manager again');
  assert.ok(w.open('N-2')[0].cause_plain.length > 0);

  undo(w.s.db, undone.changeId);
  assert.deepEqual(w.row('N-2'), after, 'undoing the Undo does it again');
  assert.deepEqual(w.open('N-2').map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_start']]);
  // Nothing is ever left with two open phases.
  assert.equal(one<{ n: number }>(w.s.db, "SELECT count(*) AS n FROM phases WHERE task_id='N-2' AND ended_at IS NULL").n, 1);
});

test('Undo of a task set aside as too big closes its question and its wait for the owner', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyTriage(w.ctx, 'N-2', { ...ANSWER, size: 'L' });
  assert.ok(r.ok && r.stage === 'held');
  assert.equal(one<{ n: number }>(w.s.db, "SELECT count(*) AS n FROM questions WHERE task_id='N-2' AND state='open'").n, 1);
  assert.deepEqual(w.open('N-2').map((p) => p.phase), ['held']);

  undo(w.s.db, r.changeId);
  assert.equal(w.row('N-2').stage, 'triage');
  assert.equal(one<{ state: string }>(w.s.db, "SELECT state FROM questions WHERE task_id='N-2'").state, 'dismissed');
  assert.deepEqual(w.open('N-2').map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_pm']]);
});

test('Undo of a lead change puts back the columns and what the task waits for, and is refused once the task changed again', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-3')").run();
  const was = w.row('N-1');
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { priority: 'critical', effort: 'max', deps: ['N-2'] })] });
  assert.ok(r.ok);
  const now = w.row('N-1');
  assert.equal(now.priority, 'critical');
  assert.deepEqual(w.deps('N-1'), ['N-2']);
  const phases = w.open('N-1');

  const undone = undo(w.s.db, r.applied[0].changeId);
  assert.deepEqual(w.row('N-1'), was, 'every column, the time it was last changed too');
  assert.deepEqual(w.deps('N-1'), ['N-3']);
  assert.deepEqual(w.open('N-1'), phases, 'its stage did not change, so its wait is left as it was');
  // Redo: the deps come back too.
  undo(w.s.db, undone.changeId);
  assert.deepEqual(w.row('N-1'), now);
  assert.deepEqual(w.deps('N-1'), ['N-2']);

  // The task changed again, in a column or in what it waits for: the Undo is refused and nothing is touched.
  const second = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { priority: 'low' })] });
  assert.ok(second.ok);
  w.s.db.prepare("UPDATE tasks SET hint='try again' WHERE id='N-1'").run();
  let snapshot = w.everything();
  assert.throws(() => undo(w.s.db, second.applied[0].changeId), refusal(409, UNDO_CHANGED_SINCE));
  assert.deepEqual(w.everything(), snapshot);

  const third = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { priority: 'high' })] });
  assert.ok(third.ok);
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-3')").run();
  snapshot = w.everything();
  assert.throws(() => undo(w.s.db, third.applied[0].changeId), refusal(409, UNDO_CHANGED_SINCE));
  assert.deepEqual(w.everything(), snapshot);
});

test('Undo of a lead change is refused when putting the old deps back would close a circle', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-1','N-3')").run();
  const r = applyLead(w.ctx, 'p1', { updates: [upd('N-1', { deps: ['N-2'] })] });
  assert.ok(r.ok);
  // Meanwhile N-3 started to wait for N-1, which is fine now and would be a circle with the old deps.
  w.s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-3','N-1')").run();
  const snapshot = w.everything();
  assert.throws(() => undo(w.s.db, r.applied[0].changeId), refusal(409, /in a circle.*Nothing was changed\.$/));
  assert.deepEqual(w.everything(), snapshot);
});

test('a pin made by Top still undoes through the same handler, and a newer change to another column does not stop it', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  const top = await w.s.call('POST', '/api/tasks/N-3/top');
  assert.equal(top.status, 200, JSON.stringify(top.json));
  assert.ok(top.json.changeId);
  assert.equal(w.row('N-3').queue_pin, 1);
  const line = one<{ before: string; after: string }>(w.s.db, 'SELECT before, after FROM changes WHERE id=?', top.json.changeId);
  assert.deepEqual([JSON.parse(line.before), JSON.parse(line.after)], [{ queue_pin: 0 }, { queue_pin: 1 }]);

  w.s.db.prepare("UPDATE tasks SET hint='try again', priority='high' WHERE id='N-3'").run();
  const undone = await w.s.call('POST', `/api/undo/${top.json.changeId}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  const task = w.row('N-3');
  assert.deepEqual([task.queue_pin, task.hint, task.priority], [0, 'try again', 'high'], 'the pin is back, the newer changes are kept');
  assert.equal(undoableTopic('tasks'), 'tasks');
  // And the Undo can itself be undone, which pins it again.
  assert.equal((await w.s.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);
  assert.equal(w.row('N-3').queue_pin, 1);
});

test('the line of a task that was made is refused with plain words, and nothing changes', async (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-4', 4, { stage: 'triage', checks: [] });
  setPhase(w.s.db, { id: 'N-4', project_id: 'p1' }, WAITING_PM, w.c.now);
  const made = record(w.s.db, { actor: 'system', via: 'engine', table: 'tasks', rowId: 'N-4', before: null, after: w.row('N-4') });
  const snapshot = w.everything();

  assert.throws(() => undo(w.s.db, made), refusal(409, /^[A-Z][^]*\. Nothing was changed\.$/));
  assert.deepEqual(w.everything(), snapshot);
  assert.equal(one<{ undone_by: string | null }>(w.s.db, 'SELECT undone_by FROM changes WHERE id=?', made).undone_by, null);

  await w.s.login();
  const over = await w.s.call('POST', `/api/undo/${made}`);
  assert.equal(over.status, 409);
  assert.match(over.json.error, /Nothing was changed\.$/);
  assert.ok(!/N-4|tasks|database|row/i.test(over.json.error), 'plain words: no id, no table');
  assert.deepEqual(w.everything(), snapshot);
});
