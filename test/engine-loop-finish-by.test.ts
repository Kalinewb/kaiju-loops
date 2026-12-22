// A 'Finish fast' loop whose Finish-by date has come starts nothing new and ends with 'Finished: the date you set (..) has come.'
import test from 'node:test';
import assert from 'node:assert/strict';
import { inTransaction, settleStoppingLoop } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishDueLoops } from '../server/engine/finish-by.ts';
import { dayMonth } from '../shared/day-month.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const slots = { free_engineer_slots: 2, free_test_slots: 2 };
const PAST = T0 - 24 * 60 * 60_000;
const FUTURE = NOW + 24 * 60 * 60_000;

async function world(t: { after: (f: () => void) => void }, loop: { goal: string; finishBy: number | null; startedAt?: number | null }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const c = clock(); const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=4').run();
  seedProject(s.db, machine.machine_id, { engineersMax: 3 });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  // started_at long before the engine's clock: the ramp lets every engineer in, so only the date can hold a build back.
  s.db.prepare('UPDATE loops SET goal=?, finish_by=?, started_at=? WHERE project_id=?').run(loop.goal, loop.finishBy, loop.startedAt === undefined ? PAST - 1000 : loop.startedAt, 'p1');
  const row = () => one<{ state: string; state_reason_code: string; state_reason_tech: string; state_reason_plain: string; state_reason_plain_by: string }>(
    s.db, 'SELECT state, state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by FROM loops WHERE project_id=?', 'p1');
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  return { ...s, ctx, machine, row, stage };
}

test('a fast loop past its date gets no build, and ends stopped with loop_finished and the day and month', async (t) => {
  const w = await world(t, { goal: 'fast', finishBy: PAST });
  addTask(w.db, 'N-1', 1);
  assert.equal(claimWork(w.ctx, w.machine.machine_id, slots), null);
  assert.equal(w.stage('N-1'), 'ready');
  assert.equal(all(w.db, "SELECT 1 FROM attempts WHERE task_id='N-1'").length, 0);
  const r = w.row();
  assert.deepEqual([r.state, r.state_reason_code, r.state_reason_plain_by], ['stopped', 'loop_finished', 'template']);
  assert.ok(r.state_reason_plain.includes(dayMonth(PAST)), r.state_reason_plain);
  assert.ok(r.state_reason_tech.trim());
  const ev = all<{ kind: string; text_code: string; task_id: string | null; actor_kind: string }>(w.db, "SELECT kind, text_code, task_id, actor_kind FROM events WHERE project_id='p1' AND text_code='loop_finished'");
  assert.deepEqual(ev.map((e) => ({ ...e })), [{ kind: 'loop', text_code: 'loop_finished', task_id: null, actor_kind: 'system' }]);
  assert.equal(all(w.db, "SELECT 1 FROM changes WHERE table_name='loops'").length, 0, 'the engine\'s own move has no Undo line');
  // Claiming again moves nothing and writes no second event.
  assert.equal(claimWork(w.ctx, w.machine.machine_id, slots), null);
  assert.equal(all(w.db, "SELECT 1 FROM events WHERE text_code='loop_finished'").length, 1);
});

test('a loop with a building task becomes stopping, then stopped with loop_finished once that task has left', async (t) => {
  const w = await world(t, { goal: 'fast', finishBy: PAST });
  addTask(w.db, 'N-1', 1, { stage: 'building', files: ['a.txt'] });
  addTask(w.db, 'N-2', 2, { files: ['b.txt'] });
  assert.equal(claimWork(w.ctx, w.machine.machine_id, slots), null);
  assert.equal(w.stage('N-2'), 'ready');
  let r = w.row();
  assert.deepEqual([r.state, r.state_reason_code], ['stopping', 'loop_finished']);
  assert.ok(r.state_reason_plain.includes(dayMonth(PAST)));
  assert.equal(inTransaction(w.ctx, () => settleStoppingLoop(w.db, 'p1')), false, 'the task is still started');
  assert.equal(w.row().state, 'stopping');
  w.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  assert.equal(inTransaction(w.ctx, () => settleStoppingLoop(w.db, 'p1')), true);
  r = w.row();
  assert.deepEqual([r.state, r.state_reason_code], ['stopped', 'loop_finished']);
  assert.ok(r.state_reason_plain.includes(dayMonth(PAST)));
});

test('a steady loop with a past date, a fast loop with a future date and a fast loop started after its date still get a build', async (t) => {
  const cases: [string, { goal: string; finishBy: number | null; startedAt?: number | null }][] = [
    ['steady, past date', { goal: 'steady', finishBy: PAST }],
    ['fast, future date', { goal: 'fast', finishBy: FUTURE }],
    ['fast, started after its date', { goal: 'fast', finishBy: PAST, startedAt: PAST + 1000 }],
  ];
  for (const [name, loop] of cases) {
    const w = await world(t, loop);
    addTask(w.db, 'N-1', 1);
    assert.ok(claimWork(w.ctx, w.machine.machine_id, slots), name);
    assert.equal(w.stage('N-1'), 'building', name);
    assert.equal(w.row().state, 'running', name);
    assert.deepEqual(inTransaction(w.ctx, () => finishDueLoops(w.db, NOW)), [], name);
  }
});

test('finishDueLoops returns the project it moved, and leaves a loop with no date or no start alone', async (t) => {
  const w = await world(t, { goal: 'fast', finishBy: PAST, startedAt: null });
  assert.deepEqual(inTransaction(w.ctx, () => finishDueLoops(w.db, PAST - 1)), [], 'before the date');
  assert.deepEqual(inTransaction(w.ctx, () => finishDueLoops(w.db, NOW)), ['p1'], 'a loop never started is due when the date comes');
  assert.equal(w.row().state, 'stopped');
  const w2 = await world(t, { goal: 'fast', finishBy: null });
  assert.deepEqual(inTransaction(w2.ctx, () => finishDueLoops(w2.db, NOW)), []);
});

test('GET /api/loops shows the loop_finished plain text for the finished loop', async (t) => {
  const w = await world(t, { goal: 'fast', finishBy: PAST });
  addTask(w.db, 'N-1', 1);
  claimWork(w.ctx, w.machine.machine_id, slots);
  const listed = (await w.call('GET', '/api/loops')).json.loops[0];
  assert.equal(listed.state, 'stopped');
  assert.equal(listed.reason.code, 'loop_finished');
  assert.equal(listed.reason.plain, `Finished: the date you set (${dayMonth(PAST)}) has come.`);
});
