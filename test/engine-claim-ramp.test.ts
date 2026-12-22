// A loop that has just started adds engineers one at a time (shared/ramp.ts), and a ready task that waits for the next one
// says why (every wait has a cause). Driven directly through claimWork with a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

/** A running loop (up to 3 engineers), started now, on a machine with 3 engineer slots and three ready tasks on different files. */
function world(o: { goal?: string; startedAt?: number | null } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=3, test_slots=3').run();
  seedProject(s.db, m.machine_id, { engineersMax: 3, files: ['a/**'] });
  s.db.prepare("UPDATE tasks SET stage='ready', title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { title: 'Show the clock', body: 'The bar should show the clock.', files: ['b/**'] });
  addTask(s.db, 'N-3', 3, { title: 'Show the date', body: 'The bar should show the date.', files: ['c/**'] });
  c.tick(5000);
  s.db.prepare('UPDATE loops SET goal=?, started_at=?').run(o.goal ?? 'steady', o.startedAt === undefined ? c.now : o.startedAt);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 3, free_test_slots: 3 });
  const openPhase = (id: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const builds = () => all(s.db, "SELECT 1 FROM jobs WHERE kind='build'").length;
  return { s, c, claim, openPhase, builds };
}

test('a loop started just now hands out one build, the next task says why it waits, and the second build starts 10 minutes later', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim()?.payload.kind, 'build');
  assert.equal(w.builds(), 1);
  w.c.tick(1000);
  assert.equal(w.claim(), null, 'only 1 of 3 engineers may work at first');
  assert.equal(w.builds(), 1);
  const wait = w.openPhase('N-2');
  assert.equal(wait.phase, 'waiting_slot');
  assert.equal(wait.cause_code, 'ramp_growing');
  // The clock started at 10:00:05 UTC, so one more engineer is allowed at 10:10.
  assert.equal(wait.cause_plain, 'For now 1 of 3 engineers may work. One more is added every 10 minutes; the next at 10:10.');
  assert.match(wait.cause_tech, /1\/3 engineers/);
  // Asking again changes nothing: the same wait.
  w.c.tick(1000);
  assert.equal(w.claim(), null);
  assert.equal(w.openPhase('N-2').id, wait.id);
  // Ten minutes after the start the second engineer is allowed.
  w.c.now = T0 + 5000 + 10 * 60_000;
  assert.equal(w.claim()?.payload.kind, 'build');
  assert.equal(w.builds(), 2);
  w.c.tick(1000);
  assert.equal(w.claim(), null, 'the third engineer comes ten minutes later');
  assert.equal(w.openPhase('N-3').cause_plain, 'For now 2 of 3 engineers may work. One more is added every 10 minutes; the next at 10:20.');
  w.c.now = T0 + 5000 + 20 * 60_000;
  assert.equal(w.claim()?.payload.kind, 'build');
  assert.equal(w.builds(), 3);
});

test('the goals full and fast start all three engineers at once', (t) => {
  for (const goal of ['full', 'fast']) {
    const w = world({ goal }); t.after(w.s.close);
    for (let i = 0; i < 3; i++) assert.equal(w.claim()?.payload.kind, 'build', `${goal}: build ${i + 1}`);
    assert.equal(w.builds(), 3);
  }
});

test('a loop with no stored start time (started before schema 8) keeps its whole count', (t) => {
  const w = world({ startedAt: null }); t.after(w.s.close);
  for (let i = 0; i < 3; i++) assert.equal(w.claim()?.payload.kind, 'build', `build ${i + 1}`);
  assert.equal(w.builds(), 3);
});
