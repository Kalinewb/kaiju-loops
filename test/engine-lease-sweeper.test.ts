// The timer that frees a task whose machine went to sleep: it sweeps once when it starts, then every `everyMs`, a failing
// sweep does not stop it, and the function it returns stops it. (`expireLeases` itself is tested in engine-apply.)
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { startLeaseSweeper } from '../server/engine/leases.ts';
import { getJob } from '../server/engine/jobs.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const LEASE_MS = 120_000; // what a claim leases for (see engine-apply: 119 s is not yet, 121 s is over)

function world(leased = true) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const job = leased ? claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })! : null;
  return { s, c, ctx, job };
}
const jobState = (w: ReturnType<typeof world>) => getJob(w.s.db, w.job!.id)!.state;
/** Lets `ms` pass with the server awake: in steps no longer than the sweeper's interval, with one turn of its timer each. */
function pass(t: TestContext, w: ReturnType<typeof world>, ms: number, everyMs = 15_000) {
  for (let left = ms; left > 0; left -= everyMs) { w.c.tick(Math.min(left, everyMs)); t.mock.timers.tick(everyMs); }
}

test('a job left leased by an earlier run, past its lease, is still leased when the sweeper starts and lost after one lease length', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const w = world(); t.after(w.s.close);
  assert.equal(jobState(w), 'leased');
  w.c.tick(LEASE_MS + 1000); // the server was stopped; the lease ended while it was down
  const stop = startLeaseSweeper(w.ctx); t.after(stop);
  assert.equal(jobState(w), 'leased', 'its computer has not had time to answer');
  pass(t, w, LEASE_MS);
  assert.equal(jobState(w), 'leased', 'one lease length has not yet passed');
  w.c.tick(1000);
  t.mock.timers.tick(15_000);
  assert.equal(jobState(w), 'lost');
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'lost'); assert.equal(a.counted, 0);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  const open = one<any>(w.s.db, 'SELECT * FROM phases WHERE ended_at IS NULL');
  assert.equal(open.phase, 'asleep'); assert.ok(open.cause_plain); assert.ok(open.cause_tech);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'asleep');
});

test('a lease that runs out later is left alone at start-up and lost after the timer ticks 15 000 ms', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const w = world(); t.after(w.s.close);
  const stop = startLeaseSweeper(w.ctx); t.after(stop);
  assert.equal(jobState(w), 'leased', 'not touched at start-up');
  pass(t, w, LEASE_MS);
  assert.equal(jobState(w), 'leased', 'one lease length has not yet passed');
  w.c.tick(1000);
  t.mock.timers.tick(14_999);
  assert.equal(jobState(w), 'leased', 'the timer has not fired yet');
  t.mock.timers.tick(1);
  assert.equal(jobState(w), 'lost');
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, 'asleep');
  assert.equal(one<any>(w.s.db, 'SELECT phase FROM phases WHERE ended_at IS NULL').phase, 'asleep');
});

test('a different everyMs is honoured: no sweep before it, one at it', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const w = world(); t.after(w.s.close);
  const stop = startLeaseSweeper(w.ctx, 4000); t.after(stop);
  pass(t, w, LEASE_MS, 4000);
  assert.equal(jobState(w), 'leased', 'one lease length has not yet passed');
  w.c.tick(1000);
  t.mock.timers.tick(3999);
  assert.equal(jobState(w), 'leased');
  t.mock.timers.tick(1);
  assert.equal(jobState(w), 'lost');
});

test('a sweep that throws is logged and the next tick still sweeps', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const logged = t.mock.method(console, 'error', () => {});
  const w = world(); t.after(w.s.close);
  const stop = startLeaseSweeper(w.ctx, 1000); t.after(stop);
  pass(t, w, LEASE_MS, 1000);
  assert.equal(jobState(w), 'leased', 'one lease length has not yet passed');
  w.c.tick(1000);
  const real = w.ctx.db.prepare.bind(w.ctx.db); const boom = new Error('database is busy');
  let thrown = 0;
  (w.ctx.db as any).prepare = (sql: string) => { thrown++; (w.ctx.db as any).prepare = real; throw boom; };
  t.mock.timers.tick(1000);
  assert.equal(thrown, 1);
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(logged.mock.calls[0].arguments[0], boom);
  assert.equal(jobState(w), 'leased', 'the failed sweep changed nothing');
  t.mock.timers.tick(1000);
  assert.equal(logged.mock.callCount(), 1, 'no second error');
  assert.equal(jobState(w), 'lost', 'the next tick swept');
});

test('the function it returns stops the timer: a lease that runs out afterwards stays leased', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const w = world(); t.after(w.s.close);
  const stop = startLeaseSweeper(w.ctx);
  stop();
  const machine = one<any>(w.s.db, 'SELECT state FROM machines').state;
  w.c.tick(LEASE_MS + 1000);
  t.mock.timers.tick(10 * 15_000);
  assert.equal(jobState(w), 'leased');
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, machine);
});

test('with nothing leased it does nothing and does not throw', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const logged = t.mock.method(console, 'error', () => {});
  const w = world(false); t.after(w.s.close);
  const before = one<any>(w.s.db, 'SELECT COUNT(*) n FROM phases').n;
  const machine = one<any>(w.s.db, 'SELECT state FROM machines').state;
  const stop = startLeaseSweeper(w.ctx); t.after(stop);
  w.c.tick(LEASE_MS * 10);
  t.mock.timers.tick(15_000 * 3);
  assert.equal(logged.mock.callCount(), 0);
  assert.equal(one<any>(w.s.db, 'SELECT COUNT(*) n FROM phases').n, before);
  assert.equal(one<any>(w.s.db, 'SELECT COUNT(*) n FROM jobs').n, 0);
  assert.equal(one<any>(w.s.db, 'SELECT state FROM machines').state, machine);
});
