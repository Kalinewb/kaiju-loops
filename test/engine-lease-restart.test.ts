// A server that was off could not hear any computer. When it starts again, a job whose lease ran out in the meantime gets
// one more lease length for its computer to answer, and no computer is shown as asleep in that time. A job ended by
// putting a safety copy back (lease_until 0) gets no such time.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { startLeaseSweeper } from '../server/engine/leases.ts';
import { getJob } from '../server/engine/jobs.ts';
import { heartbeat, hello } from '../server/engine/machines.ts';
import { finishWork } from '../server/engine/report.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { LEASE_SECONDS } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const EVERY_MS = 15_000;
/** The server comes back with one second of the job's lease left. */
const NEARLY_OUT = LEASE_SECONDS * 1000 - 1000;
const BUILT: FinishRequest = { result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] } };

/** A claimed job, then the server off for `away`, by default longer than the lease. The sweeper is not started yet. */
function world(t: TestContext, away?: number) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId);
  s.db.prepare("UPDATE machines SET state='ready'").run();
  const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  s.db.prepare("UPDATE machines SET state='running'").run();
  c.tick(away ?? ctx.leaseMs + 60_000);
  const start = () => t.after(startLeaseSweeper(ctx));
  /** Lets `ms` pass with the server awake: in steps no longer than the sweeper's interval, with one turn of its timer each. */
  const later = (ms: number) => {
    for (let left = ms; left > 0; left -= EVERY_MS) { c.tick(Math.min(left, EVERY_MS)); t.mock.timers.tick(EVERY_MS); }
  };
  const jobState = () => getJob(s.db, job.id)!.state;
  const machineState = () => one<{ state: string }>(s.db, 'SELECT state FROM machines').state;
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage;
  const attempt = () => one<{ outcome: string | null; counted: number }>(s.db, 'SELECT outcome, counted FROM attempts');
  return { s, c, ctx, job, machineId, start, later, jobState, machineState, stage, attempt };
}

test('(1) a job leased before the start and past its time is still leased right after the sweeper starts', (t) => {
  const w = world(t);
  w.start();
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.stage(), 'building');
  assert.equal(w.attempt().outcome, null);
  assert.equal(w.machineState(), 'running');
});

test('(2) the finished report of that job, sent in the grace time, is applied and the task moves on', (t) => {
  const w = world(t);
  w.start();
  w.later(w.ctx.leaseMs - 1000);
  assert.deepEqual(finishWork(w.ctx, w.machineId, w.job.id, BUILT), { ok: true, ignored: false });
  assert.equal(w.jobState(), 'done');
  assert.notEqual(w.stage(), 'building');
  assert.notEqual(w.stage(), 'ready');
  assert.notEqual(w.attempt().outcome, 'lost');
});

test('a heartbeat in the grace time keeps the job', (t) => {
  const w = world(t);
  w.start();
  w.later(w.ctx.leaseMs - 1000);
  assert.deepEqual(heartbeat(w.s.db, w.machineId, [w.job.id], w.c.now, w.ctx.leaseMs).commands, []);
  w.later(2000);
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.machineState(), 'running');
});

test('a hello in the grace time lets the computer go on with the job', (t) => {
  const w = world(t);
  w.start();
  w.later(w.ctx.leaseMs - 1000);
  const { response } = hello(w.s.db, w.machineId, {
    version: '1', os: 'linux', cores: 4, mem_mb: 8000, providers: [], in_flight: [{ job_id: w.job.id }],
  }, w.c.now, w.ctx.leaseMs);
  assert.deepEqual([response.resume, response.discard], [[w.job.id], []]);
  w.later(2000);
  assert.equal(w.jobState(), 'leased');
});

test('(3) without any word the job is lost once the grace time has passed, and the attempt is not counted', (t) => {
  const w = world(t);
  w.start();
  w.later(w.ctx.leaseMs);
  assert.equal(w.jobState(), 'leased', 'one lease length has not yet passed');
  w.later(1);
  assert.equal(w.jobState(), 'lost');
  assert.deepEqual({ ...w.attempt() }, { outcome: 'lost', counted: 0 });
  assert.equal(w.stage(), 'ready');
  assert.equal(w.machineState(), 'asleep');
  assert.deepEqual(finishWork(w.ctx, w.machineId, w.job.id, BUILT), { ok: true, ignored: true });
});

test('(4) a computer last heard before the start is not marked asleep during the grace time and is afterwards', (t) => {
  const w = world(t);
  // Nothing leased: only its silence speaks of this computer.
  w.s.db.prepare("UPDATE jobs SET state='done', lease_until=NULL").run();
  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  w.start();
  assert.equal(w.machineState(), 'ready');
  w.later(w.ctx.leaseMs);
  assert.equal(w.machineState(), 'ready');
  w.later(1);
  assert.equal(w.machineState(), 'asleep');
});

test('(5) a job ended by putting a safety copy back is lost the moment the sweeper starts, and its report is not applied', (t) => {
  const w = world(t);
  w.s.db.prepare('UPDATE jobs SET lease_until=0').run(); // as server/copy-back.ts marks it
  w.start();
  assert.equal(w.jobState(), 'lost');
  assert.equal(w.stage(), 'ready');
  assert.deepEqual(finishWork(w.ctx, w.machineId, w.job.id, BUILT), { ok: true, ignored: true });
  assert.equal(w.jobState(), 'lost');
  assert.equal(w.stage(), 'ready');
});

test('a job with one second left at the start is still leased after the first timer sweep', (t) => {
  const w = world(t, NEARLY_OUT);
  w.start();
  w.later(EVERY_MS);
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.stage(), 'building');
  assert.equal(w.attempt().outcome, null);
  assert.equal(w.machineState(), 'running');
});

test('the finished report of a job that had one second left at the start is applied', (t) => {
  const w = world(t, NEARLY_OUT);
  w.start();
  w.later(EVERY_MS);
  assert.deepEqual(finishWork(w.ctx, w.machineId, w.job.id, BUILT), { ok: true, ignored: false });
  assert.equal(w.jobState(), 'done');
  assert.notEqual(w.stage(), 'building');
  assert.notEqual(w.stage(), 'ready');
});

test('without any word a job that had one second left is lost once one lease length has passed since the start', (t) => {
  const w = world(t, NEARLY_OUT);
  w.start();
  w.later(w.ctx.leaseMs);
  assert.equal(w.jobState(), 'leased', 'one lease length has not yet passed');
  w.later(1);
  assert.equal(w.jobState(), 'lost');
  assert.deepEqual({ ...w.attempt() }, { outcome: 'lost', counted: 0 });
  assert.equal(w.stage(), 'ready');
  assert.equal(w.machineState(), 'asleep');
});

test('a lease that lasts longer than one lease length from the start keeps its own time', (t) => {
  const w = world(t, NEARLY_OUT);
  const until = w.c.now + w.ctx.leaseMs + 60_000;
  w.s.db.prepare('UPDATE jobs SET lease_until=?').run(until);
  w.start();
  assert.equal(getJob(w.s.db, w.job.id)!.lease_until, until);
  w.later(w.ctx.leaseMs + 60_000);
  assert.equal(w.jobState(), 'leased');
  w.later(1);
  assert.equal(w.jobState(), 'lost');
});
