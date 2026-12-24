// The red line of a project in development, or of a prototype, says that nothing new is started while no loop that takes
// tasks is running, and the story names the full test run again after a restart. Now is read through the real route.
// The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { takeBisect } from '../server/engine/bisect-job.ts';
import { Outbox } from '../server/engine/context.ts';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { ProjectStage } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

const MIN = 60_000;
const RED = 'a'.repeat(40);

const WHEN_IT_RUNS = '1 check fails. Nothing new is started while the loop is not running. When it runs, only Critical tasks run until the tests pass; ';
const RUNNING = '1 check fails. Only Critical tasks run until it works again; ';
const PROTOTYPE_IDLE = 'Nothing new is started while the loop is not running. When it runs, work goes on, because this project is only a prototype.';
const PROTOTYPE_ON = '. Work goes on, because this project is only a prototype.';
const NOBODY = / · no loop that takes tasks is running$/;

const STOP = "UPDATE loops SET state='stopped'";
const STOPPING = "UPDATE loops SET state='stopping'";
const START = "UPDATE loops SET state='running'";

/** A project on a running loop with a red run on RED. In development it has a repair task in 'ready'. */
async function world(t: { after: (f: () => void) => void }, stage: ProjectStage = 'development') {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { loop: true, projectStage: stage });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const run = (sql: string, ...args: string[]) => assert.ok(s.db.prepare(sql).run(...args).changes, sql);
  const applied = applyBatchResult(s.db, startBatch(s.db, 'p1', RED, c.now)!, { result: 'red', failures: [{ cmd: 'npm test', exit: 1 }] }, c.now);
  const repair = applied.repairTaskId;
  const take = () => takeBisect(ctx, new Outbox(), { id: m.machine_id });
  const count = () => all<{ n: number }>(s.db, 'SELECT total_changes() AS n')[0]!.n;
  const runs = () => all<{ n: number }>(s.db, 'SELECT count(*) AS n FROM batches')[0]!.n;
  const line = async () => {
    const r = await s.call('GET', `/api/now?since=${T0}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [only] = (r.json as NowAnswer).red;
    assert.ok(only);
    const { status } = only;
    assert.ok(status.tech.trim() && status.plain.trim(), 'both wordings');
    assert.doesNotMatch(status.plain, /N-\d|p1|npm|test\//);
    return status;
  };
  /** A second loop of the project, running, with this job. */
  const addLoop = (job: 'check' | 'maintain') => s.db.prepare("INSERT INTO loops (id, project_id, job, state, sort) VALUES (?, 'p1', ?, 'running', 1)").run(`${job}-loop`, job);
  return { s, c, ctx, machine: m, run, repair, take, count, runs, line, addLoop };
}

async function assertEnds(line: () => Promise<{ tech: string; plain: string }>, idle: boolean, ending: string) {
  const status = await line();
  assert.ok(status.plain.endsWith(`${idle ? WHEN_IT_RUNS : RUNNING}${ending}.`), status.plain);
  if (idle) assert.match(status.tech, NOBODY);
  else assert.doesNotMatch(status.tech, /no loop that takes tasks/);
}

test('stopped, an open repair that nobody builds waits for the loop; after the start the line is as before', async (t) => {
  const w = await world(t);
  assert.ok(w.repair);
  await assertEnds(w.line, false, 'a repair is being built');
  w.run(STOP);
  await assertEnds(w.line, true, 'the repair starts then');
  assert.doesNotMatch((await w.line()).plain, /is being built/);
  const before = w.runs();
  w.run(START);
  await assertEnds(w.line, false, 'a repair is being built');
  assert.equal(w.runs(), before);
});

test('a repair that is really being built is still said to be built', async (t) => {
  const w = await world(t);
  w.run(STOPPING);
  await assertEnds(w.line, true, 'the repair starts then');
  w.run("UPDATE tasks SET stage='building' WHERE id=?", w.repair!);
  await assertEnds(w.line, true, 'a repair is being built');
  w.run(STOP);
  await assertEnds(w.line, true, 'the repair starts then');
  const job = createJob(w.s.db, { kind: 'build', projectId: 'p1', taskId: w.repair!, machineId: w.machine.machine_id, payload: {} as never }, w.c.now);
  leaseJob(w.s.db, job, w.c.now, w.ctx.leaseMs);
  await assertEnds(w.line, true, 'a repair is being built');
});

test('stopped with a repair merged, or with none, each keeps its own ending', async (t) => {
  const w = await world(t);
  w.run(STOP);
  w.run("UPDATE tasks SET stage='dropped' WHERE id=?", w.repair!);
  await assertEnds(w.line, true, 'no repair is being built yet');
  w.run("UPDATE tasks SET stage='merged', merged_at=" + w.c.now + ", merged_sha='fix' WHERE id=?", w.repair!);
  await assertEnds(w.line, true, 'a repair has just been merged and the next test run checks it');
});

test('a prototype says that nothing new is started while the loop is not running', async (t) => {
  const w = await world(t, 'prototype');
  const on = await w.line();
  assert.ok(on.plain.endsWith(PROTOTYPE_ON), on.plain);
  assert.match(on.tech, / · stage prototype: work continues$/);
  w.run(STOP);
  const off = await w.line();
  assert.ok(off.plain.endsWith(`. ${PROTOTYPE_IDLE}`), off.plain);
  assert.match(off.tech, / · stage prototype: holds nothing back · no loop that takes tasks is running$/);
});

test('a checking loop does not count as running, a maintenance loop does', async (t) => {
  const w = await world(t);
  w.run(STOP);
  w.addLoop('check');
  await assertEnds(w.line, true, 'the repair starts then');
  w.addLoop('maintain');
  await assertEnds(w.line, false, 'a repair is being built');
});

test('after a stop and a start the story names the full test run again, once each time', async (t) => {
  const w = await world(t, 'maintained');
  const job = w.take();
  assert.ok(job);
  const ended = w.c.now;
  assert.deepEqual(finishWork(w.ctx, w.machine.machine_id, job.id, { result: { outcome: 'not_run', detail: 'The repository could not be reached.' } }), { ok: true, ignored: false });
  assert.equal(w.take(), null);
  assert.ok(startBatch(w.s.db, 'p1', 'b'.repeat(40), w.c.now));
  w.c.now = ended + 30 * MIN;
  const lines = () => all<{ text_plain: string }>(w.s.db, "SELECT text_plain FROM events WHERE text_code IN ('bisect_again','bisect_waits') ORDER BY rowid").map((e) => e.text_plain);
  const testing = words('bisect_waits', { why: 'testing' }).plain;
  const stopped = words('bisect_waits', { why: 'stopped' }).plain;
  assert.equal(w.take(), null);
  assert.equal(lines().at(-1), testing);
  for (let round = 0; round < 2; round++) {
    const before = lines().length;
    w.run(STOP);
    assert.equal(w.take(), null);
    w.run(START);
    assert.equal(w.take(), null);
    assert.deepEqual(lines().slice(before), [stopped, testing]);
    for (let i = 0; i < 20; i++) { w.c.tick(MIN); assert.equal(w.take(), null); }
    assert.equal(lines().length, before + 2);
  }
});

test('reading Now writes nothing', async (t) => {
  for (const stage of ['development', 'prototype'] as const) {
    const w = await world(t, stage);
    w.run(STOP);
    const before = w.count();
    await w.line();
    assert.equal(w.count(), before);
  }
});
