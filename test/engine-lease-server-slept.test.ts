// A server on a computer that sleeps is not started again when the computer wakes: the sweeper's timer only fires late.
// No computer could be heard in between, so that turn does what the start does: a job gets one lease length for its
// computer to answer, and no computer is shown as asleep in that time. What has ended for another reason ends at once.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { startLeaseSweeper } from '../server/engine/leases.ts';
import { getJob } from '../server/engine/jobs.ts';
import { heartbeat } from '../server/engine/machines.ts';
import { finishWork } from '../server/engine/report.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const EVERY_MS = 15_000;
const HOUR = 60 * 60_000;
/** The one statement that gives leases their time. */
const OPENING = /^UPDATE jobs SET lease_until=/;
const BUILT: FinishRequest = { result: { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] } };

/** A claimed job, and a sweeper that started when it was claimed. */
function world(t: TestContext, everyMs = EVERY_MS) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const logged = t.mock.method(console, 'error', () => {});
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId);
  s.db.prepare("UPDATE machines SET state='ready'").run();
  const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  s.db.prepare("UPDATE machines SET state='running'").run();

  /** Every statement asked for, and the errors the next ones fail with. */
  const asked: string[] = [];
  const fail: { when: (sql: string) => boolean; error: Error }[] = [];
  const real = s.db.prepare.bind(s.db);
  (ctx.db as any).prepare = (sql: string) => {
    asked.push(sql);
    if (fail.length && fail[0].when(sql)) throw fail.shift()!.error;
    return real(sql);
  };
  /** Makes the next `times` statements that match `when` fail, one after the other. */
  const breakNext = (when: (sql: string) => boolean, times = 1) => {
    const errors = Array.from({ length: times }, (_, i) => new Error(`database is locked (${i + 1})`));
    fail.push(...errors.map((error) => ({ when, error })));
    return errors;
  };

  t.after(startLeaseSweeper(ctx, everyMs));
  /** The computer of the server sleeps for `ms`: the clock jumps, and the timer fires once, late. */
  const sleep = (ms = HOUR) => { c.tick(ms); t.mock.timers.tick(everyMs); };
  /** Lets `ms` pass with the server awake: in steps no longer than the sweeper's interval, with one turn of its timer each. */
  const later = (ms: number) => { for (let left = ms; left > 0; left -= everyMs) sleep(Math.min(left, everyMs)); };
  const jobState = () => getJob(s.db, job.id)!.state;
  const leaseUntil = () => getJob(s.db, job.id)!.lease_until;
  const machineState = () => one<{ state: string }>(s.db, 'SELECT state FROM machines').state;
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage;
  const attempt = () => ({ ...one<{ outcome: string | null; counted: number }>(s.db, 'SELECT outcome, counted FROM attempts') });
  const loopRow = () => ({ ...one<{ state: string; state_reason_code: string | null }>(s.db, "SELECT state, state_reason_code FROM loops WHERE id='p1'") });
  /** The loop goes fast and its Finish-by date is `ms` from now. */
  const finishIn = (ms: number) => s.db.prepare("UPDATE loops SET goal='fast', finish_by=?, started_at=? WHERE id='p1'").run(c.now + ms, c.now - 1000);
  const errors = () => logged.mock.calls.map((call) => call.arguments[0]);
  return { s, c, ctx, job, machineId, sleep, later, breakNext, asked, errors, jobState, leaseUntil, machineState, stage, attempt, loopRow, finishIn };
}

test('(1) after an hour of sleep the job is still leased, its task is still being built and its computer is not asleep', (t) => {
  const w = world(t);
  w.sleep();
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.leaseUntil(), w.c.now + w.ctx.leaseMs);
  assert.equal(w.stage(), 'building');
  assert.equal(w.attempt().outcome, null);
  assert.equal(w.machineState(), 'running');
  assert.deepEqual(w.errors(), []);
});

test('(2) a finished report sent within one lease length after the sleep is applied and the task moves on', (t) => {
  const w = world(t);
  w.sleep();
  w.later(w.ctx.leaseMs - 1000);
  assert.deepEqual(finishWork(w.ctx, w.machineId, w.job.id, BUILT), { ok: true, ignored: false });
  assert.equal(w.jobState(), 'done');
  assert.notEqual(w.stage(), 'building');
  assert.notEqual(w.stage(), 'ready');
  assert.notEqual(w.attempt().outcome, 'lost');
});

test('(2) a heartbeat within one lease length after the sleep keeps the job', (t) => {
  const w = world(t);
  w.sleep();
  w.later(w.ctx.leaseMs - 1000);
  assert.deepEqual(heartbeat(w.s.db, w.machineId, [w.job.id], w.c.now, w.ctx.leaseMs).commands, []);
  w.later(2000);
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.machineState(), 'running');
});

test('(3) without any word the job is lost once one lease length has passed since the late turn, and is not counted', (t) => {
  const w = world(t);
  w.sleep();
  w.later(w.ctx.leaseMs);
  assert.equal(w.jobState(), 'leased', 'one lease length has not yet passed');
  assert.equal(w.machineState(), 'running');
  w.later(1);
  assert.equal(w.jobState(), 'lost');
  assert.deepEqual(w.attempt(), { outcome: 'lost', counted: 0 });
  assert.equal(w.stage(), 'ready');
  assert.equal(w.machineState(), 'asleep');
  assert.deepEqual(finishWork(w.ctx, w.machineId, w.job.id, BUILT), { ok: true, ignored: true });
});

test('(4) a job ended by putting a safety copy back gets no time: it is lost in the late turn', (t) => {
  const w = world(t);
  w.s.db.prepare('UPDATE jobs SET lease_until=0').run(); // as server/copy-back.ts marks it
  w.sleep();
  assert.equal(w.jobState(), 'lost');
  assert.equal(w.stage(), 'ready');
  assert.equal(w.machineState(), 'running', 'no computer stopped answering');
  assert.deepEqual(finishWork(w.ctx, w.machineId, w.job.id, BUILT), { ok: true, ignored: true });
});

test('(4) a loop whose Finish-by date came during the sleep is ended in the late turn', (t) => {
  const w = world(t);
  w.finishIn(HOUR / 2);
  w.sleep();
  assert.equal(w.jobState(), 'leased');
  // Its task is still being built, so the loop finishes that one first.
  assert.deepEqual(w.loopRow(), { state: 'stopping', state_reason_code: 'loop_finished' });
});

test('(5) a turn that comes up to three intervals late gives no extra time: the lease keeps its own end', (t) => {
  for (const everyMs of [EVERY_MS, 4000]) {
    t.mock.timers.reset();
    const w = world(t, everyMs);
    const until = w.leaseUntil()!;
    w.sleep(3 * everyMs);
    assert.equal(w.leaseUntil(), until, `${everyMs}: three intervals is not a sleep`);
    w.later(until - w.c.now);
    assert.equal(w.jobState(), 'leased');
    w.later(1);
    assert.equal(w.jobState(), 'lost');
  }
});

test('(5) a turn that comes just over three intervals late is a sleep', (t) => {
  const w = world(t);
  w.sleep(3 * EVERY_MS + 1);
  assert.equal(w.leaseUntil(), w.c.now + w.ctx.leaseMs);
});

test('(5) turns that fail are turns all the same: the server was awake, so no extra time follows them', (t) => {
  const w = world(t);
  const until = w.leaseUntil();
  const boom = w.breakNext((sql) => !OPENING.test(sql), 4);
  w.later(4 * EVERY_MS);
  assert.deepEqual(w.errors(), boom);
  w.later(EVERY_MS);
  assert.equal(w.leaseUntil(), until);
});

test('(6) a second sleep is handled like the first', (t) => {
  const w = world(t);
  w.sleep();
  w.later(w.ctx.leaseMs - 1000);
  w.sleep();
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.leaseUntil(), w.c.now + w.ctx.leaseMs);
  assert.equal(w.machineState(), 'running');
  w.later(w.ctx.leaseMs);
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.machineState(), 'running');
  w.later(1);
  assert.equal(w.jobState(), 'lost');
  assert.equal(w.machineState(), 'asleep');
});

test('(7) when the time cannot be written in the late turn nothing is swept, the fault is logged once and the next turn does it', (t) => {
  const w = world(t);
  w.finishIn(HOUR / 2);
  const until = w.leaseUntil();
  const [boom] = w.breakNext((sql) => OPENING.test(sql));
  const before = w.asked.length;
  w.sleep();
  assert.deepEqual(w.errors(), [boom]);
  assert.equal(w.asked.length, before + 1, 'only the time was tried');
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.leaseUntil(), until);
  assert.equal(w.machineState(), 'running');
  assert.equal(w.loopRow().state, 'running');
  w.later(EVERY_MS);
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.leaseUntil(), w.c.now + w.ctx.leaseMs);
  assert.equal(w.machineState(), 'running');
  assert.equal(w.loopRow().state, 'stopping', 'the sweep followed');
  assert.deepEqual(w.errors(), [boom]);
  w.later(w.ctx.leaseMs + 1);
  assert.equal(w.jobState(), 'lost');
});
