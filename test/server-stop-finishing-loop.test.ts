// State transitions of a loop that is finishing on its date: a second Stop ends it but keeps 'Finished', so the next Start of
// Build brings the team's checking loops back with it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { dayMonth } from '../shared/day-month.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60_000;
const PAST = T0 - DAY;

interface Row { state: string; code: string | null; tech: string | null; plain: string | null; by: string | null; started_at: number | null }

/** A project 'p1' whose fast Build loop is past its date, with a task open and the team's running fast checking loop 'c1'. */
async function world(t: TestContext, o: { finishBy?: number } = {}) {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, clock());
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=4, test_slots=4, last_seen_at=?").run(T0);
  seedProject(s.db, machine, { engineersMax: 3 });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("UPDATE loops SET goal='fast', finish_by=?, started_at=? WHERE id='p1'").run(o.finishBy ?? PAST, PAST - 1000);

  const check = (id: string, state = 'running', reason: string | null = null) => {
    s.db.prepare(`INSERT INTO loops (id, project_id, name, job, wakes, of_team, sort, state, goal, started_at, engineers_max, state_reason_code, state_reason_tech, state_reason_plain)
      VALUES (?,'p1',?,'check','daily',1,?,?,'fast',?,0,?,?,?)`)
      .run(id, id, id === 'c1' ? 2 : 3, state, PAST - 1000, reason, reason, reason);
  };
  check('c1');

  /** A task the loop has started and not ended. */
  const openTask = (loopId: string) => {
    addTask(s.db, 'N-1', 1, { stage: 'building' });
    s.db.prepare("INSERT INTO attempts (id, task_id, n, loop_id, machine_id, started_at) VALUES ('a-1','N-1',1,?,?,1)").run(loopId, machine);
  };
  const endTask = () => assert.ok(inTransaction(ctx, (ob) => applyEvent(ctx, ob, 'N-1', { type: 'job_failed', error: 'x' })));

  const row = (id: string) => ({ ...one<Row>(s.db,
    'SELECT state, state_reason_code AS code, state_reason_tech AS tech, state_reason_plain AS plain, state_reason_plain_by AS by, started_at FROM loops WHERE id=?', id) });
  const state = (id: string) => [row(id).state, row(id).code];
  const sweep = () => { expireLeases(ctx); };
  const post = async (path: string) => {
    const r = await s.call('POST', path);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const stop = () => post('/api/loops/p1/stop');
  const start = () => post('/api/loops/p1/start');
  const undo = (r: Awaited<ReturnType<typeof post>>) => post(`/api/undo/${r.headers.get('x-change-id')}`);
  return { ...s, check, openTask, endTask, row, state, sweep, post, stop, start, undo };
}

/** The date of 'p1' has come while its task is open: Build is stopping, the check stopped, both finished. */
async function finishing(t: TestContext) {
  const w = await world(t);
  w.openTask('p1');
  w.sweep();
  assert.deepEqual(w.state('p1'), ['stopping', 'loop_finished']);
  assert.deepEqual(w.state('c1'), ['stopped', 'loop_finished']);
  return w;
}

test('(1) a Stop of a Build finishing on its date stops it and keeps the finished reason', async (t) => {
  const w = await finishing(t);
  const before = w.row('p1');
  assert.ok(before.tech);
  assert.equal(before.plain, `Finished: the date you set (${dayMonth(PAST)}) has come.`);

  const stopped = await w.stop();
  assert.ok(stopped.headers.get('x-change-id'), 'one undo line');
  assert.deepEqual(w.row('p1'), { ...before, state: 'stopped' });
  const listed = (await w.call('GET', '/api/loops')).json.loops[0];
  assert.equal(listed.state, 'stopped');
  assert.deepEqual(listed.reason, { code: 'loop_finished', tech: before.tech, plain: before.plain });
});

test('(2) the next Start runs Build and its check again, and a sweep leaves both running', async (t) => {
  const w = await finishing(t);
  await w.stop();
  await w.start();
  for (const id of ['p1', 'c1']) {
    assert.equal(w.row(id).state, 'running', id);
    assert.equal(w.row(id).started_at, T0, id);
  }
  w.sweep();
  assert.deepEqual([w.row('p1').state, w.row('c1').state], ['running', 'running']);
});

test('(3) Undo of that Start puts both back to stopped and finished, with their old start times', async (t) => {
  const w = await finishing(t);
  await w.stop();
  const was = { p1: w.row('p1'), c1: w.row('c1') };
  await w.undo(await w.start());
  assert.deepEqual({ p1: w.row('p1'), c1: w.row('c1') }, was);
  assert.deepEqual(w.state('p1'), ['stopped', 'loop_finished']);
  assert.equal(w.row('p1').started_at, PAST - 1000);
  assert.equal(w.row('c1').started_at, PAST - 1000);
});

test('(4) Undo of the Stop gives stopping and finished, and Build is stopped and finished when its task ends', async (t) => {
  const w = await finishing(t);
  const before = w.row('p1');
  await w.undo(await w.stop());
  assert.deepEqual(w.row('p1'), before);
  w.endTask();
  assert.deepEqual(w.row('p1'), { ...before, state: 'stopped' });
});

test('(5) a check the owner had paused is not started by that Start', async (t) => {
  const w = await world(t);
  w.check('paused', 'stopped', 'loop_stopped_owner');
  w.openTask('p1');
  w.sweep();
  await w.stop();
  await w.start();
  assert.equal(w.row('c1').state, 'running');
  assert.deepEqual(w.state('paused'), ['stopped', 'loop_stopped_owner']);
});

test('(6) a Build the owner stopped twice says so, and its next Start starts no paused check', async (t) => {
  const w = await world(t, { finishBy: T0 + DAY });
  w.db.prepare("UPDATE loops SET state='stopped', state_reason_code='loop_stopped_owner' WHERE id='c1'").run();
  w.openTask('p1');
  assert.equal((await w.stop()).json.state, 'stopping');
  assert.equal((await w.stop()).json.state, 'stopped');
  const owner = words('loop_stopped_owner');
  const { code, tech, plain } = w.row('p1');
  assert.deepEqual({ code, tech, plain }, { code: owner.code, tech: owner.tech, plain: owner.plain });
  await w.start();
  assert.deepEqual(w.state('c1'), ['stopped', 'loop_stopped_owner']);
});

test('(7) a second Stop of a finishing maintenance loop keeps the finished reason', async (t) => {
  const w = await world(t, { finishBy: T0 + DAY });
  w.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, goal, finish_by, started_at) VALUES ('m','p1','Look after','maintain',9,'running','fast',?,?)")
    .run(PAST, PAST - 1000);
  w.openTask('m');
  w.sweep();
  const before = w.row('m');
  assert.deepEqual(w.state('m'), ['stopping', 'loop_finished']);
  await w.post('/api/project-loops/m/stop');
  assert.deepEqual(w.row('m'), { ...before, state: 'stopped' });
});
