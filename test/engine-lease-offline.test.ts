// A machine the owner took offline stays offline when its lease runs out: the sweep frees the job and the task as for
// any lost lease, but only a machine that was not offline is shown as asleep. (The timer is tested in
// engine-lease-sweeper.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { getJob } from '../server/engine/jobs.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const LEASE_MS = 120_000; // what a claim leases for (see engine-apply: 119 s is not yet, 121 s is over)

/** One machine with one claimed job, the machine row then put in `machineState`. */
function world(machineState: string) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  s.db.prepare('UPDATE machines SET state=? WHERE id=?').run(machineState, m.machine_id);
  return { s, c, ctx, job, machineId: m.machine_id };
}
const machineState = (w: ReturnType<typeof world>) => one<any>(w.s.db, 'SELECT state FROM machines WHERE id=?', w.machineId).state;

/** What every lost lease does, whatever the machine's state: the job and attempt are lost, the task waits with a cause. */
function assertFreed(w: ReturnType<typeof world>, lost: { id: string }[]) {
  assert.deepEqual(lost.map((j) => j.id), [w.job.id], 'the sweep returns the one lost job');
  assert.equal(getJob(w.s.db, w.job.id)!.state, 'lost');
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'lost'); assert.equal(a.counted, 0, 'a lost attempt does not count against the task');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  const open = one<any>(w.s.db, 'SELECT * FROM phases WHERE ended_at IS NULL');
  assert.equal(open.phase, 'asleep');
  assert.ok(open.cause_tech, 'the wait has a technical cause');
  assert.ok(open.cause_plain, 'the wait has a plain cause');
}

test('an offline machine stays offline when its lease runs out; the job is lost and the task is ready again', (t) => {
  const w = world('offline'); t.after(w.s.close);
  assert.equal(getJob(w.s.db, w.job.id)!.state, 'leased');
  assert.equal(machineState(w), 'offline');
  w.c.tick(LEASE_MS + 1000);
  const lost = expireLeases(w.ctx);
  assert.equal(machineState(w), 'offline', 'a machine that went offline is not shown as asleep');
  assertFreed(w, lost);
});

for (const before of ['running', 'ready']) {
  test(`a ${before} machine is asleep after its lease runs out`, (t) => {
    const w = world(before); t.after(w.s.close);
    assert.equal(machineState(w), before);
    w.c.tick(LEASE_MS + 1000);
    const lost = expireLeases(w.ctx);
    assert.equal(machineState(w), 'asleep');
    assertFreed(w, lost);
  });
}

test('before the lease runs out the sweep changes nothing, offline or not', (t) => {
  for (const before of ['offline', 'running']) {
    const w = world(before); t.after(w.s.close);
    w.c.tick(LEASE_MS - 1000);
    assert.deepEqual(expireLeases(w.ctx), []);
    assert.equal(machineState(w), before);
    assert.equal(getJob(w.s.db, w.job.id)!.state, 'leased');
  }
});
