import test from 'node:test';
import assert from 'node:assert/strict';
import { createJob, expireJobs, extendLeases, finishJob, getJob, leaseNext, leasedCount } from '../server/engine/jobs.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';

function world() {
  const s = setup(); const m = joinMachine(s.db); const other = joinMachine(s.db, 'Other');
  seedProject(s.db, m.machine_id);
  return { s, m: m.machine_id, other: other.machine_id };
}
const spec = (machineId: string | null, priority = 0, kind: 'checks' | 'merge' | 'review' = 'checks') => ({ kind, projectId: 'p1', machineId, priority });

test('a job is made queued, with its payload and no lease', (t) => {
  const w = world(); t.after(w.s.close);
  const id = createJob(w.s.db, { ...spec(w.m), payload: { a: 1 } }, T0);
  const j = getJob(w.s.db, id)!;
  assert.equal(j.state, 'queued'); assert.equal(j.lease_until, null); assert.deepEqual(JSON.parse(j.payload), { a: 1 }); assert.equal(j.created_at, T0);
});

test('the highest priority is leased first, then the oldest; only the machine\'s own kinds and jobs', (t) => {
  const w = world(); t.after(w.s.close);
  const old = createJob(w.s.db, spec(w.m, 0), T0);
  const critical = createJob(w.s.db, spec(w.m, 30), T0 + 10);
  const newer = createJob(w.s.db, spec(w.m, 0), T0 + 20);
  const elsewhere = createJob(w.s.db, spec(w.other, 99), T0);
  const merge = createJob(w.s.db, spec(w.m, 0, 'merge'), T0);
  const lease = () => leaseNext(w.s.db, { machineId: w.m, kinds: ['checks'], now: T0 + 100, leaseMs: 120_000 })?.id;
  assert.equal(lease(), critical);
  assert.equal(lease(), old);
  assert.equal(lease(), newer);
  assert.equal(lease(), undefined);
  assert.equal(getJob(w.s.db, elsewhere)!.state, 'queued', 'another machine\'s job is not touched');
  assert.equal(getJob(w.s.db, merge)!.state, 'queued', 'another kind is not touched');
  assert.equal(getJob(w.s.db, critical)!.lease_until, T0 + 100 + 120_000);
  assert.equal(leasedCount(w.s.db, w.m, ['checks']), 3);
  assert.equal(leaseNext(w.s.db, { machineId: w.m, kinds: [], now: T0, leaseMs: 1 }), null);
});

test('a lease is extended only for the jobs the machine holds', (t) => {
  const w = world(); t.after(w.s.close);
  const mine = createJob(w.s.db, spec(w.m), T0);
  const queued = createJob(w.s.db, spec(w.m), T0 + 1);
  const theirs = createJob(w.s.db, spec(w.other), T0);
  leaseNext(w.s.db, { machineId: w.m, kinds: ['checks'], now: T0, leaseMs: 1000 });
  leaseNext(w.s.db, { machineId: w.other, kinds: ['checks'], now: T0, leaseMs: 1000 });
  const done = extendLeases(w.s.db, w.m, [mine, queued, theirs, 'nope'], T0 + 500, 120_000);
  assert.deepEqual(done.length, 1);
  assert.equal(getJob(w.s.db, mine)!.lease_until, T0 + 500 + 120_000);
  assert.equal(getJob(w.s.db, theirs)!.lease_until, T0 + 1000, 'not extended for the wrong machine');
});

test('finish works once: the first ends the job, the second and a stranger\'s change nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const id = createJob(w.s.db, spec(w.m), T0);
  assert.equal(finishJob(w.s.db, id, w.m, 'done', {}, T0 + 1).first, false, 'a job nobody leased cannot be finished');
  leaseNext(w.s.db, { machineId: w.m, kinds: ['checks'], now: T0, leaseMs: 1000 });
  assert.equal(finishJob(w.s.db, id, w.other, 'done', { x: 1 }, T0 + 2).first, false, 'another machine cannot finish it');
  assert.equal(finishJob(w.s.db, id, w.m, 'done', { x: 1 }, T0 + 3).first, true);
  const j = getJob(w.s.db, id)!;
  assert.equal(j.state, 'done'); assert.equal(j.ended_at, T0 + 3); assert.equal(j.lease_until, null); assert.deepEqual(JSON.parse(j.result!), { x: 1 });
  assert.equal(finishJob(w.s.db, id, w.m, 'failed', { x: 2 }, T0 + 9).first, false);
  assert.equal(getJob(w.s.db, id)!.state, 'done'); assert.equal(getJob(w.s.db, id)!.ended_at, T0 + 3);
});

test('a lease past its time is lost, at the fixed clock given; a job still in time is not', (t) => {
  const w = world(); t.after(w.s.close);
  const a = createJob(w.s.db, spec(w.m), T0), b = createJob(w.s.db, spec(w.m), T0 + 1);
  leaseNext(w.s.db, { machineId: w.m, kinds: ['checks'], now: T0, leaseMs: 1000 });
  leaseNext(w.s.db, { machineId: w.m, kinds: ['checks'], now: T0, leaseMs: 5000 });
  assert.deepEqual(expireJobs(w.s.db, T0 + 1000).map((j) => j.id), [], 'the lease ends after its time, not at it');
  assert.deepEqual(expireJobs(w.s.db, T0 + 1001).map((j) => j.id), [a]);
  assert.equal(getJob(w.s.db, a)!.state, 'lost'); assert.equal(getJob(w.s.db, b)!.state, 'leased');
  assert.deepEqual(expireJobs(w.s.db, T0 + 1001), [], 'a lost job is not lost twice');
  assert.deepEqual(expireJobs(w.s.db, T0 + 9999).map((j) => j.id), [b]);
});
