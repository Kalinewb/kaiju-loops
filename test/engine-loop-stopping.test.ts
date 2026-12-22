// Stopping a loop that has started tasks: Stop writes 'stopping' (with its words) and the engine writes 'stopped' when the
// last started task has left building, tests, review and merging. A stopping loop takes no new work, its engineers still
// count as at work on Now, and Ask does not say that no loop is running.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import type { FlowEvent } from '../shared/flow.ts';
import type { NowAnswer } from '../shared/now.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import type { SeedOptions } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;
const slots = { free_engineer_slots: 2, free_test_slots: 2 };

async function world(t: { after: (f: () => void) => void }, o: SeedOptions = {}) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const c = clock(); const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=4').run();
  seedProject(s.db, machine.machine_id, { engineersMax: 3, ...o });
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  /** A task in `stage`, with the open attempt a started task has. */
  const started = (id: string, seq: number, stage: string, files: string[] = []) => {
    addTask(s.db, id, seq, { stage, files });
    s.db.prepare('INSERT INTO attempts (id, task_id, n, machine_id, started_at) VALUES (?,?,1,?,?)').run(`${id}-a1`, id, machine.machine_id, T0);
  };
  const apply = (id: string, event: FlowEvent) => inTransaction(ctx, (ob) => applyEvent(ctx, ob, id, event));
  const loop = () => one<{ state: string; state_reason_code: string; state_reason_plain: string; state_reason_plain_by: string }>(
    s.db, 'SELECT state, state_reason_code, state_reason_plain, state_reason_plain_by FROM loops WHERE project_id=?', 'p1');
  const lines = () => one<{ n: number }>(s.db, "SELECT COUNT(*) AS n FROM changes WHERE table_name='loops'").n;
  const now = async (): Promise<NowAnswer> => (await s.call('GET', `/api/now?since=${DAY}`)).json;
  return { ...s, ctx, c, machine, started, apply, loop, lines, now, stop: () => s.call('POST', '/api/loops/p1/stop'), start: () => s.call('POST', '/api/loops/p1/start') };
}

const stage = (db: DatabaseSync, id: string) => one<{ stage: string }>(db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
const loopsList = async (w: Awaited<ReturnType<typeof world>>) => (await w.call('GET', '/api/loops')).json.loops[0];

test('stop with a building task writes stopping, in both wordings, and Loops shows the plain one', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building');
  const r = await w.stop();
  assert.equal(r.status, 200);
  assert.equal(r.json.state, 'stopping');
  assert.equal(r.json.reason.code, 'loop_stopping');
  const row = w.loop();
  assert.deepEqual([row.state, row.state_reason_code, row.state_reason_plain_by], ['stopping', 'loop_stopping', 'template']);
  const listed = await loopsList(w);
  assert.equal(listed.state, 'stopping');
  assert.equal(listed.reason.plain, 'Stopping: it finishes the tasks it has already started, and starts nothing new.');
  assert.ok(listed.reason.tech.trim());
  assert.equal(stage(w.db, 'N-1'), 'building', 'Stop does not touch the started task');
  assert.ok(r.headers.get('x-change-id'), 'it has an Undo line');
});

test('every started stage keeps a stopping loop stopping', async (t) => {
  for (const st of ['building', 'tests', 'review', 'merging']) {
    const w = await world(t);
    w.started('N-1', 1, st);
    assert.equal((await w.stop()).json.state, 'stopping', st);
  }
});

test('stop with no started task writes stopped at once, with the owner words; a ready-only project too', async (t) => {
  const none = await world(t);
  const r = await none.stop();
  assert.equal(r.json.state, 'stopped');
  assert.equal(r.json.reason.code, 'loop_stopped_owner');
  assert.equal(r.json.reason.plain, 'Stopped by you. Start it when you want it to go on.');

  const ready = await world(t);
  addTask(ready.db, 'N-1', 1); addTask(ready.db, 'N-2', 2, { stage: 'merged' }); addTask(ready.db, 'N-3', 3, { stage: 'held' });
  const r2 = await ready.stop();
  assert.equal(r2.json.state, 'stopped');
  assert.equal(ready.loop().state_reason_code, 'loop_stopped_owner');
  assert.equal(stage(ready.db, 'N-1'), 'ready');
});

test('with two started tasks the loop stays stopping after the first ends, however it ends, and is stopped after the second', async (t) => {
  // A merge, a failure that holds the task (one attempt allowed) and a task dropping back to ready.
  const w = await world(t, { maxAttempts: 1 });
  w.started('N-1', 1, 'merging'); w.started('N-2', 2, 'building'); w.started('N-3', 3, 'building');
  await w.stop();
  assert.equal(w.loop().state, 'stopping');
  const lines = w.lines(); w.ctx.seen.length = 0;

  assert.ok(w.apply('N-1', { type: 'merge_done', result: { outcome: 'merged', sha: 'cafe1234' } }));
  assert.equal(stage(w.db, 'N-1'), 'merged');
  assert.equal(w.loop().state, 'stopping', 'two started tasks are left, then one');
  assert.ok(w.apply('N-2', { type: 'build_done', result: { outcome: 'error', files_changed: [] } }));
  assert.equal(stage(w.db, 'N-2'), 'held');
  assert.equal(w.loop().state, 'stopping', 'one started task is left');
  assert.ok(!w.ctx.seen.some((m) => m.topic === 'loops'), 'nothing is announced while it still stops');

  assert.ok(w.apply('N-3', { type: 'job_failed', error: 'the machine went away' }));
  assert.equal(stage(w.db, 'N-3'), 'ready');
  const row = w.loop();
  assert.deepEqual([row.state, row.state_reason_code, row.state_reason_plain, row.state_reason_plain_by],
    ['stopped', 'loop_stopped_owner', 'Stopped by you. Start it when you want it to go on.', 'template']);
  assert.ok(w.ctx.seen.some((m) => m.topic === 'loops'), 'open Loops screens are told');
  assert.equal(w.lines(), lines, 'the engine\'s move leaves no Undo line');
  assert.equal((await loopsList(w)).state, 'stopped');
});

test('a task that moves from one started stage to another does not end the stopping', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building');
  await w.stop();
  assert.ok(w.apply('N-1', { type: 'build_done', result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['a.txt'] } }));
  assert.equal(stage(w.db, 'N-1'), 'tests');
  assert.equal(w.loop().state, 'stopping');
});

test('a running loop stays running when its last started task ends', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building');
  assert.ok(w.apply('N-1', { type: 'job_failed', error: 'x' }));
  assert.equal(w.loop().state, 'running');
});

test('a stopping loop gets no claim for a ready task; a running one does', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building', ['a.txt']); // files that N-2 does not touch, so only the loop's state can hold it back
  addTask(w.db, 'N-2', 2, { files: ['b.txt'] });
  await w.stop();
  assert.equal(w.loop().state, 'stopping');
  assert.equal(claimWork(w.ctx, w.machine.machine_id, slots), null);
  assert.equal(stage(w.db, 'N-2'), 'ready');
  assert.equal(all(w.db, "SELECT 1 FROM attempts WHERE task_id='N-2'").length, 0);
  await w.start();
  // The ramp (one engineer at first) is not what this test is about. The route stamped the start with the app's clock, an hour
  // after the engine's fixed one, so two hours back puts the start an hour before the engine's now: all engineers are allowed.
  w.db.prepare('UPDATE loops SET started_at = started_at - 7200000').run();
  const job = claimWork(w.ctx, w.machine.machine_id, slots);
  assert.ok(job, 'the same ready task is taken once the loop runs again');
  assert.equal(stage(w.db, 'N-2'), 'building');
});

test('Now shows the building task\'s engineer at work while stopping, and nobody once stopped', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building');
  assert.deepEqual([(await w.now()).figures.atWork, (await w.now()).figures.engineers], [1, 3]);
  await w.stop();
  const stopping = (await w.now()).figures;
  assert.equal(stopping.atWork, 1, 'the engineer is still at work');
  assert.equal(stopping.engineers, 0, 'the total counts running loops only');
  assert.match(stopping.idle.plain, /finishes the tasks it has already started/);
  w.apply('N-1', { type: 'job_failed', error: 'x' });
  assert.equal(w.loop().state, 'stopped');
  const stopped = (await w.now()).figures;
  assert.deepEqual([stopped.atWork, stopped.engineers], [0, 0]);
  assert.match(stopped.idle.plain, /^No loop is running\./);
});

test('Ask does not say no loop is running while a stopping loop has a building task', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building');
  await w.stop();
  const ask = async () => (await w.call('GET', `/api/ask?q=waiting&since=${DAY}`)).json;
  const stopping = await ask();
  assert.ok(!JSON.stringify(stopping).includes('No loop is running'), JSON.stringify(stopping));
  w.apply('N-1', { type: 'job_failed', error: 'x' });
  // Once it has stopped, the task that dropped back to ready waits for the loop, and that is what Ask says.
  assert.match(JSON.stringify(await ask()), /Stopped by you/);
});

test('Stop on a stopping loop writes stopped at once with its own Undo line, and Undo returns stopping', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building');
  await w.stop();
  const lines = w.lines();
  const again = await w.stop();
  assert.equal(again.json.state, 'stopped');
  assert.equal(again.json.reason.code, 'loop_stopped_owner');
  assert.equal(w.lines(), lines + 1);
  const id = again.headers.get('x-change-id')!;
  assert.ok(id);
  assert.equal(stage(w.db, 'N-1'), 'building', 'the started task is left as it is');
  assert.equal((await w.call('POST', `/api/undo/${id}`)).status, 200);
  const row = w.loop();
  assert.deepEqual([row.state, row.state_reason_code], ['stopping', 'loop_stopping']);
});

test('Undo of a stop is refused once the engine has settled the loop, and Start on a stopping loop runs it again', async (t) => {
  const w = await world(t);
  w.started('N-1', 1, 'building');
  const id = (await w.stop()).headers.get('x-change-id')!;
  w.apply('N-1', { type: 'job_failed', error: 'x' });
  assert.equal(w.loop().state, 'stopped');
  assert.equal((await w.call('POST', `/api/undo/${id}`)).status, 409, 'Undo would lose the engine\'s newer change');
  assert.equal(w.loop().state, 'stopped');

  const w2 = await world(t);
  w2.started('N-1', 1, 'building');
  await w2.stop();
  const r = await w2.start();
  assert.equal(r.json.state, 'running');
  assert.equal(r.json.reason.code, 'loop_running');
  assert.ok(r.headers.get('x-change-id'));
});

test('Undo back to stopping after the last started task ended writes stopped, so no loop is left stopping for ever', async (t) => {
  // Undo of the second Stop, and Undo of a Start on a stopping loop: both put 'stopping' back.
  for (const second of ['stop', 'start'] as const) {
    const w = await world(t);
    w.started('N-1', 1, 'building');
    await w.stop();
    const id = (await w[second]()).headers.get('x-change-id')!;
    assert.ok(w.apply('N-1', { type: 'job_failed', error: 'x' }));
    assert.equal((await w.call('POST', `/api/undo/${id}`)).status, 200, second);
    const row = w.loop();
    assert.deepEqual([row.state, row.state_reason_code], ['stopped', 'loop_stopped_owner'], second);
  }
});
