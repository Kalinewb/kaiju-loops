// While the main line is red, a project in development or maintained starts only Critical and repair tasks; the others wait
// with the cause written, and are claimed again when the main line works.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

function world(stage = 'development') {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5, projectStage: stage as never });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  s.db.prepare("UPDATE tasks SET priority='medium' WHERE id='N-1'").run();
  s.db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(T0 - 60_000, 'p1');
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const open = (id: string) => all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const taskOf = (job: any) => (job ? one<any>(s.db, 'SELECT task_id FROM attempts WHERE id=?', job.payload.attempt_id)?.task_id ?? job.payload.task_id : null);
  return { s, claim, open, taskOf };
}

function assertHeld(w: ReturnType<typeof world>, id: string) {
  const open = w.open(id);
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_red');
  assert.equal(open[0].cause_code, 'waiting_red');
  assert.match(open[0].cause_plain, /Notch/);
  assert.ok(open[0].cause_tech && open[0].cause_tech !== open[0].cause_plain);
}

test('red main line: the Critical task is built, the Medium task waits with its cause', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { priority: 'critical' });
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'build');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'building');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  assertHeld(w, 'N-1');
});

test('red main line: a repair task is claimed', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { kind: 'repair' });
  assert.ok(w.claim());
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'building');
  assertHeld(w, 'N-1');
});

test('a prototype project is never held', (t) => {
  const w = world('prototype'); t.after(w.s.close);
  assert.ok(w.claim());
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'building');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE cause_code='waiting_red'").length, 0);
});

test('a maintained project is held the same way', (t) => {
  const w = world('maintained'); t.after(w.s.close);
  assert.equal(w.claim(), null);
  assertHeld(w, 'N-1');
});

test('asking again does not add a second open phase', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim(), null);
  assert.equal(w.claim(), null);
  assertHeld(w, 'N-1');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-1' AND cause_code='waiting_red'").length, 1);
});

test('when the main line works again the held task is claimed and the red wait is gone', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim(), null);
  w.s.db.prepare('UPDATE projects SET red_since=NULL WHERE id=?').run('p1');
  assert.ok(w.claim());
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'building');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-1' AND ended_at IS NULL AND cause_code='waiting_red'").length, 0);
  assert.equal(w.open('N-1').length, 1);
});

test('a task that is not yet picked after the main line works shows a normal wait, not the red one', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, {});
  assert.equal(w.claim(), null);
  w.s.db.prepare('UPDATE projects SET red_since=NULL WHERE id=?').run('p1');
  assert.ok(w.claim());
  const other = ['N-1', 'N-2'].find((id) => one<any>(w.s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage === 'ready')!;
  const open = w.open(other);
  assert.equal(open.length, 1);
  assert.notEqual(open[0].cause_code, 'waiting_red');
});
