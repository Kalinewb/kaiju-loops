// When the gradual start (shared/ramp.ts) lets one more engineer work, the project's history says so once: a 'ramp' line
// with both wordings, written by the claim even when nothing is ready, and not again for the same start and count.
// loops.started_at is set directly, in the engine's own clock: the route stamps the app's clock, not T0 (V-395).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MIN = 60_000;
const S = T0;

interface RampLine { at: number; task_id: string | null; actor_kind: string; kind: string; text_code: string; text_tech: string; text_plain: string; text_plain_by: string; data: string }

/** A running loop (up to 3 engineers) on a machine with 3 engineer slots, with `ready` ready tasks on different files. */
function world(o: { goal?: string; startedAt?: number | null; ready?: number } = {}) {
  const s = setup(); const c = clock(S); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=3, test_slots=3').run();
  seedProject(s.db, m.machine_id, { engineersMax: 3, files: ['a/**'] });
  s.db.prepare("UPDATE tasks SET title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  for (let i = 2; i <= (o.ready ?? 1); i++) addTask(s.db, `N-${i}`, i, { title: `Show thing ${i}`, body: `The bar should show thing ${i}.`, files: [`f${i}/**`] });
  s.db.prepare('UPDATE loops SET goal=?, started_at=?').run(o.goal ?? 'steady', o.startedAt === undefined ? S : o.startedAt);
  const claimAt = (min: number) => { c.now = S + min * MIN; return claimWork(ctx, m.machine_id, { free_engineer_slots: 3, free_test_slots: 3 }); };
  const lines = () => all<RampLine>(s.db, "SELECT at, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by, data FROM events WHERE project_id='p1' AND kind='ramp' ORDER BY at, rowid");
  return { s, c, claimAt, lines };
}

test('the word ramp_step has both wordings, and the full count keeps ramp_full', async () => {
  const { words } = await import('../shared/words.ts');
  assert.deepEqual({ ...words('ramp_step', { allowed: 2, max: 3 }) }, { code: 'ramp_step', tech: 'ramp: 2/3 engineers allowed', plain: 'One more engineer may work now: 2 of 3.' });
  assert.equal(words('ramp_full', { max: 3 }).plain, 'All 3 engineers may work.');
});

test('each step of the gradual start writes one history line, and a repeat claim writes none', (t) => {
  const w = world(); t.after(w.s.close);
  w.claimAt(5);
  assert.deepEqual(w.lines(), [], 'at 5 minutes only the first engineer may work: nothing to say');
  w.claimAt(11);
  const [step, ...more] = w.lines();
  assert.equal(more.length, 0);
  assert.equal(step.text_code, 'ramp_step');
  assert.equal(step.text_plain, 'One more engineer may work now: 2 of 3.');
  assert.equal(step.text_tech, 'ramp: 2/3 engineers allowed');
  assert.equal(step.text_plain_by, 'template');
  assert.equal(step.actor_kind, 'system');
  assert.equal(step.task_id, null);
  assert.equal(step.at, S + 11 * MIN);
  assert.deepEqual(JSON.parse(step.data), { started: S, allowed: 2 });
  w.claimAt(12);
  assert.equal(w.lines().length, 1, 'the same step is not written twice');
  w.claimAt(21);
  const lines = w.lines();
  assert.equal(lines.length, 2);
  assert.equal(lines[1].text_code, 'ramp_full');
  assert.equal(lines[1].text_plain, 'All 3 engineers may work.');
  assert.equal(lines[1].text_tech, 'ramp: full count 3');
  assert.deepEqual(JSON.parse(lines[1].data), { started: S, allowed: 3 });
  w.claimAt(40);
  assert.equal(w.lines().length, 2, 'nothing more once all engineers may work');
});

test('a step is written while ready tasks wait for it, and the wait is unchanged', (t) => {
  const w = world({ ready: 3 }); t.after(w.s.close);
  assert.equal(w.claimAt(1)?.payload.kind, 'build');
  assert.equal(w.claimAt(2), null, 'only 1 of 3 engineers may work at first');
  assert.deepEqual(w.lines(), []);
  assert.equal(w.claimAt(10.5)?.payload.kind, 'build');
  assert.equal(w.lines().length, 1);
  assert.equal(w.lines()[0].text_plain, 'One more engineer may work now: 2 of 3.');
});

test('the goals full and fast, and a loop with no stored start, say nothing', (t) => {
  for (const o of [{ goal: 'full' }, { goal: 'fast' }, { startedAt: null }]) {
    const w = world(o); t.after(w.s.close);
    for (const min of [5, 11, 21]) w.claimAt(min);
    assert.deepEqual(w.lines(), [], JSON.stringify(o));
  }
});

test('a loop started again writes its steps again', (t) => {
  const w = world(); t.after(w.s.close);
  w.claimAt(11); w.claimAt(21);
  assert.equal(w.lines().length, 2);
  // The owner starts the loop again 30 minutes in: a new start time.
  w.s.db.prepare('UPDATE loops SET started_at=?').run(S + 30 * MIN);
  w.claimAt(35);
  assert.equal(w.lines().length, 2, 'the new start has not reached its first step yet');
  w.claimAt(41);
  w.claimAt(42);
  w.claimAt(51);
  const lines = w.lines();
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.slice(2).map((l) => [l.text_code, JSON.parse(l.data)]), [
    ['ramp_step', { started: S + 30 * MIN, allowed: 2 }],
    ['ramp_full', { started: S + 30 * MIN, allowed: 3 }],
  ]);
});
