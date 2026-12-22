// When the machine takes fewer engineers at once than the loop has, the gradual start's history line and its wait name the
// machine's count, never the loop's: nobody is told that more engineers may work than really can.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MIN = 60_000;
const S = T0;

interface RampLine { text_code: string; text_tech: string; text_plain: string; data: string }

/** A steady loop started at S with more engineers than its machine has slots, with `ready` ready tasks on different files. */
function world(o: { engineersMax: number; slots: number; ready?: number }) {
  const s = setup(); const c = clock(S); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=?, test_slots=3').run(o.slots);
  seedProject(s.db, m.machine_id, { engineersMax: o.engineersMax, files: ['a/**'] });
  s.db.prepare("UPDATE tasks SET title='Show the battery', body='The bar should show the battery.' WHERE id='N-1'").run();
  for (let i = 2; i <= (o.ready ?? 1); i++) addTask(s.db, `N-${i}`, i, { title: `Show thing ${i}`, body: `The bar should show thing ${i}.`, files: [`f${i}/**`] });
  s.db.prepare('UPDATE loops SET goal=?, started_at=?').run('steady', S);
  const claimAt = (min: number) => { c.now = S + min * MIN; return claimWork(ctx, m.machine_id, { free_engineer_slots: o.slots, free_test_slots: 3 }); };
  const lines = () => all<RampLine>(s.db, "SELECT text_code, text_tech, text_plain, data FROM events WHERE project_id='p1' AND kind='ramp' ORDER BY at, rowid");
  const openPhase = (id: string) => one<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { s, claimAt, lines, openPhase };
}

test('3 engineers on a machine that takes 2: one line, and it never says all 3 may work', (t) => {
  const w = world({ engineersMax: 3, slots: 2 }); t.after(w.s.close);
  for (const min of [5, 11, 21, 40]) w.claimAt(min);
  const lines = w.lines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text_code, 'ramp_full_slots');
  assert.equal(lines[0].text_plain, '2 of 3 engineers may work: the machine takes only 2 at once.');
  assert.deepEqual(JSON.parse(lines[0].data), { started: S, allowed: 2 });
  assert.ok(lines.every((l) => l.text_plain !== 'All 3 engineers may work.'));
});

test('4 engineers on a machine that takes 3: a step counts against 3, then the line names the machine', (t) => {
  const w = world({ engineersMax: 4, slots: 3 }); t.after(w.s.close);
  w.claimAt(11);
  assert.deepEqual(w.lines().map((l) => [l.text_code, l.text_plain]), [['ramp_step', 'One more engineer may work now: 2 of 3.']]);
  w.claimAt(21);
  assert.equal(w.lines().length, 2);
  assert.equal(w.lines()[1].text_code, 'ramp_full_slots');
  assert.equal(w.lines()[1].text_plain, '3 of 4 engineers may work: the machine takes only 3 at once.');
  w.claimAt(31);
  assert.equal(w.lines().length, 2, 'the loop\'s fourth engineer changes nothing on this machine');
});

test('a task waiting for the gradual start counts against what the machine takes', (t) => {
  const w = world({ engineersMax: 3, slots: 2, ready: 3 }); t.after(w.s.close);
  assert.equal(w.claimAt(1)?.payload.kind, 'build');
  assert.equal(w.claimAt(2), null);
  const wait = w.openPhase('N-2');
  assert.equal(wait.cause_code, 'ramp_growing');
  assert.ok(wait.cause_plain.startsWith('For now 1 of 2 engineers may work.'), wait.cause_plain);
});

test('the word ramp_full_slots has both wordings', () => {
  assert.equal(words('ramp_full_slots', { allowed: 2, max: 3 }).tech, "ramp: full at 2, capped by the machine's engineer slots (loop count 3)");
  assert.equal(words('ramp_full_slots', { allowed: 2, max: 3 }).plain, '2 of 3 engineers may work: the machine takes only 2 at once.');
});
