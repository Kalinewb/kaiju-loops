// The first look at lost jobs runs as the server starts. When the database cannot be written then, the server goes on:
// the timer tries again, nothing is swept until the leases of before the start have their time, and that time is counted
// from the moment it was written. When only the first sweep fails, the next turn does it.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { startLeaseSweeper } from '../server/engine/leases.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const EVERY_MS = 15_000;
/** The one statement that gives the leases of before the start their time. */
const OPENING = /^UPDATE jobs SET lease_until=/;

/** A claimed job, then the server off for longer than its lease. The sweeper is not started yet. */
function world(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const logged = t.mock.method(console, 'error', () => {});
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId);
  s.db.prepare("UPDATE machines SET state='ready'").run();
  const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  s.db.prepare("UPDATE machines SET state='running'").run();
  c.tick(ctx.leaseMs + 60_000);

  /** Every statement the sweeper asked for, and the errors the next ones fail with. */
  const asked: string[] = [];
  const fail: { when: (sql: string) => boolean; error: Error }[] = [];
  const real = s.db.prepare.bind(s.db);
  const watch = () => {
    (ctx.db as any).prepare = (sql: string) => {
      asked.push(sql);
      if (fail.length && fail[0].when(sql)) throw fail.shift()!.error;
      return real(sql);
    };
  };
  /** Makes the next `times` statements that match `when` fail, one after the other. */
  const breakNext = (when: (sql: string) => boolean, times = 1) => {
    const errors = Array.from({ length: times }, (_, i) => new Error(`database is locked (${i + 1})`));
    fail.push(...errors.map((error) => ({ when, error })));
    return errors;
  };

  const start = () => { watch(); const stop = startLeaseSweeper(ctx); t.after(stop); return stop; };
  /** Moves the clock on in one jump, and lets the sweeper's timer fire once at the new time. */
  const jump = (ms: number) => { c.tick(ms); t.mock.timers.tick(EVERY_MS); };
  /** Lets `ms` pass with the server awake: in steps no longer than the sweeper's interval, with one turn of its timer each. */
  const later = (ms: number) => { for (let left = ms; left > 0; left -= EVERY_MS) jump(Math.min(left, EVERY_MS)); };
  const row = <T>(sql: string) => ({ ...(real(sql).get() as object) }) as T;
  const jobState = () => row<{ state: string }>('SELECT state FROM jobs').state;
  const leaseUntil = () => row<{ lease_until: number }>('SELECT lease_until FROM jobs').lease_until;
  const machineState = () => row<{ state: string }>('SELECT state FROM machines').state;
  const openings = () => asked.filter((sql) => OPENING.test(sql)).length;
  const errors = () => logged.mock.calls.map((call) => call.arguments[0]);
  return { s, c, ctx, start, jump, later, breakNext, asked, openings, errors, jobState, leaseUntil, machineState };
}

test('(1) when the first database call of the start throws, the sweeper starts all the same, logs it once and can be stopped', (t) => {
  const w = world(t);
  const [boom] = w.breakNext(() => true);
  let stop: unknown;
  assert.doesNotThrow(() => { stop = w.start(); });
  assert.equal(typeof stop, 'function');
  assert.deepEqual(w.errors(), [boom]);
  assert.equal(w.asked.length, 1, 'nothing was swept');
  assert.match(w.asked[0], OPENING);
  assert.doesNotThrow(stop as () => void);
});

test('(2) a job that ran out while the server was off is kept at the next turn, has one lease length from it and is lost only after that', (t) => {
  const w = world(t);
  w.breakNext((sql) => OPENING.test(sql));
  w.start();
  w.later(EVERY_MS);
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.leaseUntil(), w.c.now + w.ctx.leaseMs);
  w.later(w.ctx.leaseMs);
  assert.equal(w.jobState(), 'leased', 'one lease length has not yet passed');
  w.later(1);
  assert.equal(w.jobState(), 'lost');
  assert.equal(one<{ stage: string }>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
});

test('(3) its computer is not shown as asleep in that time, and is afterwards when it stays quiet', (t) => {
  const w = world(t);
  // Nothing leased: only its silence speaks of this computer.
  w.s.db.prepare("UPDATE jobs SET state='done', lease_until=NULL").run();
  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  w.breakNext((sql) => OPENING.test(sql));
  w.start();
  w.jump(w.ctx.leaseMs); // the first turn that works, long after the start
  assert.equal(w.machineState(), 'ready');
  w.later(w.ctx.leaseMs);
  assert.equal(w.machineState(), 'ready');
  w.later(1);
  assert.equal(w.machineState(), 'asleep');
});

test('(4) while the time cannot be written nothing is swept and each failure is logged; the first success is followed by a sweep', (t) => {
  const w = world(t);
  const boom = w.breakNext((sql) => OPENING.test(sql), 3);
  w.start();
  w.later(EVERY_MS);
  w.later(EVERY_MS);
  assert.deepEqual(w.errors(), boom);
  assert.deepEqual(w.asked.filter((sql) => !OPENING.test(sql)), [], 'nothing was swept');
  assert.equal(w.jobState(), 'leased');
  assert.equal(w.machineState(), 'running');
  w.later(EVERY_MS);
  assert.equal(w.errors().length, 3);
  assert.equal(w.openings(), 4);
  assert.ok(w.asked.length > 4, 'the sweep followed');
  assert.match(w.asked[3], OPENING);
});

test('(5) when only the first sweep throws, it is logged, the next turn does the work and the lease times are not set again', (t) => {
  const w = world(t);
  const [boom] = w.breakNext((sql) => !OPENING.test(sql));
  assert.doesNotThrow(() => w.start());
  assert.deepEqual(w.errors(), [boom]);
  const until = w.leaseUntil();
  assert.equal(until, w.c.now + w.ctx.leaseMs);
  w.later(w.ctx.leaseMs + 1);
  assert.equal(w.jobState(), 'lost', 'the time still counts from the start');
  assert.equal(w.openings(), 1);
  assert.equal(w.errors().length, 1);
});

test('(6) a job ended by putting a safety copy back is lost at the first sweep that works', (t) => {
  const w = world(t);
  w.s.db.prepare('UPDATE jobs SET lease_until=0').run(); // as server/copy-back.ts marks it
  w.breakNext((sql) => OPENING.test(sql));
  w.start();
  assert.equal(w.jobState(), 'leased');
  w.later(EVERY_MS);
  assert.equal(w.jobState(), 'lost');
});

test('(7) after it is stopped nothing more is tried', (t) => {
  const w = world(t);
  w.breakNext((sql) => OPENING.test(sql));
  const stop = w.start();
  stop();
  w.later(w.ctx.leaseMs * 2);
  w.later(EVERY_MS);
  assert.equal(w.asked.length, 1);
  assert.equal(w.errors().length, 1);
  assert.equal(w.jobState(), 'leased');
});
