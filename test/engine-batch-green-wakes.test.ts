// A green batch result that turns the main line green ends the "tests fail" wait of every task held by it, so the board
// never shows a wait whose cause is gone. Other waits, other projects and lines that were not red stay as they are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { setPhase } from '../server/engine/apply.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';

const RED = { phase: 'waiting_red', cause: { code: 'waiting_red', params: { project: 'Notch', since: '09:00' } } } as never;

function world(red = true) {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  addTask(s.db, 'N-2', 2);
  addTask(s.db, 'N-3', 3);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, red_since) VALUES ('p2','O','Other',?,'development',?,?)").run(m.machine_id, T0, T0 - 1000);
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('O-1','p2',1,'t','','ready',?,'medium','feature',?,'[]',?,?)").run(T0, '[{"cmd":"true","expect":"exit0"}]', T0, T0);
  if (red) s.db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(T0 - 60_000, 'p1');
  const task = (id: string) => one<any>(s.db, 'SELECT id, project_id FROM tasks WHERE id=?', id);
  setPhase(s.db, task('N-1'), RED, T0);
  setPhase(s.db, task('N-2'), { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: {} } } as never, T0);
  setPhase(s.db, task('O-1'), RED, T0);
  const open = (id: string) => all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const batch = () => startBatch(s.db, 'p1', 'sha1', T0 + 1000)!;
  return { s, open, batch };
}

test('a green result on a red line gives the held task the normal start wait', (t) => {
  const w = world(); t.after(w.s.close);
  const r = applyBatchResult(w.s.db, w.batch(), { result: 'green' }, T0 + 2000);
  assert.equal(r.turnedGreen, true);
  const open = w.open('N-1');
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_start');
  assert.equal(open[0].cause_code, 'waiting_start');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE project_id='p1' AND phase='waiting_red' AND ended_at IS NULL").length, 0);
});

test('a task of another project keeps its red wait', (t) => {
  const w = world(); t.after(w.s.close);
  applyBatchResult(w.s.db, w.batch(), { result: 'green' }, T0 + 2000);
  const open = w.open('O-1');
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_red');
});

test('a task with another wait keeps it', (t) => {
  const w = world(); t.after(w.s.close);
  applyBatchResult(w.s.db, w.batch(), { result: 'green' }, T0 + 2000);
  const open = w.open('N-2');
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_limit');
});

test('a red result and a run that could not run leave the red wait as it is', (t) => {
  const w = world(); t.after(w.s.close);
  applyBatchResult(w.s.db, w.batch(), { result: 'red', failures: [{ cmd: 'npm test', exit: 1 }] }, T0 + 2000);
  assert.equal(w.open('N-1')[0].phase, 'waiting_red');
  applyBatchResult(w.s.db, w.batch(), { result: 'not_run' }, T0 + 3000);
  assert.equal(w.open('N-1').length, 1);
  assert.equal(w.open('N-1')[0].phase, 'waiting_red');
});

test('a second green result for the same run changes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const id = w.batch();
  applyBatchResult(w.s.db, id, { result: 'green' }, T0 + 2000);
  const before = all(w.s.db, 'SELECT * FROM phases ORDER BY id');
  assert.equal(applyBatchResult(w.s.db, id, { result: 'green' }, T0 + 3000).outcome, 'ignored');
  assert.deepEqual(all(w.s.db, 'SELECT * FROM phases ORDER BY id'), before);
});

test('a green result on a line that was not red touches no wait', (t) => {
  const w = world(false); t.after(w.s.close);
  const r = applyBatchResult(w.s.db, w.batch(), { result: 'green' }, T0 + 2000);
  assert.equal(r.turnedGreen, undefined);
  assert.equal(w.open('N-1')[0].phase, 'waiting_red');
});
