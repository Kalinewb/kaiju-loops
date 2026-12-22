// When the runner itself reports no free engineer slots, nothing is built, but the ready tasks of a running loop still say why they
// wait (every wait has a cause): the same "waiting for a free engineer" wait as when the stored slots are used up. A task held by
// another wait keeps that wait. Driven directly through claimWork with a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { words } from '../shared/words.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

/** A running loop (up to 2 engineers) on a machine with 2 engineer slots and one ready task. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=2, test_slots=2').run();
  seedProject(s.db, m.machine_id, { engineersMax: 2, files: ['a/**'] });
  s.db.prepare("UPDATE tasks SET stage='ready', title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  c.tick(5000);
  const claim = (req = { free_engineer_slots: 0, free_test_slots: 2 }) => claimWork(ctx, m.machine_id, req);
  const openPhases = (id: string) => all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { s, c, ctx, m, claim, openPhases };
}

test('a runner with no free engineer slot starts nothing, and the ready task says it waits for a free engineer, the same wait on a repeat claim', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim(), null, 'nothing is handed out');
  // (2) no build job and no attempt.
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='build'").length, 0, 'no build job exists');
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 0, 'no attempt was started');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  // (1) the task has one open wait with its cause.
  const open = w.openPhases('N-1');
  assert.equal(open.length, 1, 'one open phase');
  assert.equal(open[0].phase, 'waiting_slot');
  assert.equal(open[0].cause_code, 'waiting_slot');
  assert.equal(open[0].cause_plain, words('waiting_slot', { busy: 2, max: 2 }).plain);
  assert.equal(open[0].cause_tech, words('waiting_slot', { busy: 2, max: 2 }).tech);
  // (3) asking again keeps the same phase.
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  const again = w.openPhases('N-1');
  assert.equal(again.length, 1);
  assert.equal(again[0].id, open[0].id, 'the same wait, not a new one');
  // A runner with a free slot builds it, and the wait ends.
  w.c.tick(1000);
  const job = w.claim({ free_engineer_slots: 1, free_test_slots: 2 });
  assert.ok(job, 'the build is handed out');
  assert.equal(job.payload.kind, 'build');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'building');
});

test('with the main line red, a task held for it keeps that wait when the runner reports no free engineer slot', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(w.c.now);
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  const open = w.openPhases('N-1');
  assert.equal(open.length, 1);
  assert.equal(open[0].phase, 'waiting_red');
  assert.equal(open[0].cause_code, 'waiting_red');
  const first = open[0].id;
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhases('N-1')[0].id, first, 'the red wait is kept');
  assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='build'").length, 0);
});

test('a loop that is not running leaves its ready tasks without a slot wait when the runner reports no free engineer slot', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  addTask(w.s.db, 'N-2', 2, { files: ['b/**'] });
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhases('N-1').filter((p) => p.phase === 'waiting_slot').length, 0);
  assert.equal(w.openPhases('N-2').filter((p) => p.phase === 'waiting_slot').length, 0);
});
