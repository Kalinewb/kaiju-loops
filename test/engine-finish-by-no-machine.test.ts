// A 'Finish fast' loop ends on its Finish-by date also when no computer asks for work: the lease sweep ends it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases, startLeaseSweeper } from '../server/engine/leases.ts';
import { dayMonth } from '../shared/day-month.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60_000;
const PAST = T0 - DAY;
const slots = { free_engineer_slots: 2, free_test_slots: 2 };

async function world(t: TestContext, loop: { goal?: string; finishBy?: number; startedAt?: number } = {}) {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  await s.login();
  const c = clock(); const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=4, test_slots=4, last_seen_at=?").run(T0);
  seedProject(s.db, machine, { engineersMax: 3 });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("UPDATE loops SET goal=?, finish_by=?, started_at=? WHERE id='p1'")
    .run(loop.goal ?? 'fast', loop.finishBy ?? PAST, loop.startedAt ?? PAST - 1000);
  const row = (id = 'p1') => one<{ state: string; state_reason_code: string | null; state_reason_tech: string | null; state_reason_plain: string | null }>(
    s.db, 'SELECT state, state_reason_code, state_reason_tech, state_reason_plain FROM loops WHERE id=?', id);
  const stage = (id: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  const history = () => all(s.db, "SELECT 1 FROM events WHERE text_code='loop_finished'").length;
  /** The computer stopped answering long ago. */
  const asleep = () => s.db.prepare("UPDATE machines SET state='asleep'").run();
  /** The topics published while `work` ran. */
  const published = (work: () => void) => { const from = ctx.seen.length; work(); return ctx.seen.slice(from).map((m) => m.topic); };
  const writes = () => one<{ n: number }>(s.db, 'SELECT total_changes() n').n;
  return { ...s, c, ctx, machine, row, stage, history, asleep, published, writes };
}
type World = Awaited<ReturnType<typeof world>>;

async function sweepEnds(w: World) {
  assert.deepEqual(w.published(() => expireLeases(w.ctx)), ['loops']);
  const r = w.row();
  assert.deepEqual([r.state, r.state_reason_code], ['stopped', 'loop_finished']);
  assert.ok(r.state_reason_tech);
  assert.equal(r.state_reason_plain, `Finished: the date you set (${dayMonth(PAST)}) has come.`);
  assert.equal(w.history(), 1);
  const listed = (await w.call('GET', '/api/loops')).json.loops[0];
  assert.deepEqual([listed.state, listed.reason.code, listed.reason.plain], ['stopped', 'loop_finished', r.state_reason_plain]);
  const before = w.writes();
  assert.deepEqual(w.published(() => expireLeases(w.ctx)), []);
  assert.equal(w.writes(), before, 'a second sweep writes nothing');
}

test('(1) a loop past its date whose computer is asleep and never claims is stopped by one sweep', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-1', 1);
  w.asleep();
  await sweepEnds(w);
});

test('(2) a loop past its date in a project without a computer is stopped by one sweep', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-1', 1);
  w.db.prepare('UPDATE projects SET machine_id=NULL').run();
  w.asleep();
  await sweepEnds(w);
});

test('(3) the sweep that loses the job of a computer that went away stops the loop, with no stopping in between', async (t) => {
  const w = await world(t, { finishBy: T0 + 30_000 });
  addTask(w.db, 'N-1', 1);
  assert.ok(claimWork(w.ctx, w.machine, slots));
  assert.equal(w.stage('N-1'), 'building');
  w.c.tick(w.ctx.leaseMs + 1000);
  let lost = 0;
  const topics = w.published(() => { lost = expireLeases(w.ctx).length; });
  assert.equal(lost, 1);
  assert.equal(topics.filter((x) => x === 'loops').length, 1);
  assert.equal(w.stage('N-1'), 'ready');
  assert.deepEqual([w.row().state, w.row().state_reason_code], ['stopped', 'loop_finished']);
  assert.equal(w.history(), 1);
});

test('(4) with a task waiting in review, and no job to lose, the loop becomes stopping', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-1', 1, { stage: 'review' });
  w.asleep();
  assert.deepEqual(w.published(() => expireLeases(w.ctx)), ['loops']);
  assert.deepEqual([w.row().state, w.row().state_reason_code], ['stopping', 'loop_finished']);
  assert.equal(w.stage('N-1'), 'review');
});

test('(5) a steady loop with a past date, a later date and a start after the date are left alone', async (t) => {
  const cases: [string, Parameters<typeof world>[1]][] = [
    ['steady, past date', { goal: 'steady' }],
    ['fast, later date', { finishBy: T0 + DAY }],
    ['fast, started after its date', { startedAt: PAST + 1000 }],
  ];
  for (const [name, loop] of cases) {
    const w = await world(t, loop);
    assert.deepEqual(w.published(() => expireLeases(w.ctx)), [], name);
    assert.equal(w.row().state, 'running', name);
    assert.equal(w.history(), 0, name);
  }
});

test('(6) the sweeper ends at its start a loop whose date came while the server was off', async (t) => {
  const w = await world(t);
  w.asleep();
  t.after(startLeaseSweeper(w.ctx));
  assert.deepEqual([w.row().state, w.row().state_reason_code], ['stopped', 'loop_finished']);
});

test('(7) a computer that asks for work after the sweep gets none, and the history has one line', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-1', 1);
  expireLeases(w.ctx);
  assert.equal(claimWork(w.ctx, w.machine, slots), null);
  assert.equal(w.stage('N-1'), 'ready');
  assert.equal(w.history(), 1);
});

test('(8) with a Build and a maintenance loop, only the one whose date has come ends', async (t) => {
  for (const [due, other] of [['p1', 'm'], ['m', 'p1']]) {
    const w = await world(t);
    w.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, goal, started_at) VALUES ('m','p1','Look after','maintain',1,'running','fast',?)")
      .run(PAST - 1000);
    w.db.prepare('UPDATE loops SET finish_by=? WHERE id=?').run(PAST, due);
    w.db.prepare('UPDATE loops SET finish_by=? WHERE id=?').run(T0 + DAY, other);
    expireLeases(w.ctx);
    assert.deepEqual([w.row(due).state, w.row(due).state_reason_code], ['stopped', 'loop_finished'], due);
    assert.equal(w.row(other).state, 'running', other);
    assert.equal(w.history(), 1, due);
  }
});
