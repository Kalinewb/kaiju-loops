// Reaching the server (web/src/lib/connection.ts): which screen the app starts on, whether the connection is lost,
// and asking again by itself while it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connection, retryWhileLost, startState } from '../web/src/lib/connection.ts';

const never = () => new Promise<never>(() => {});
const tick = () => new Promise<void>((r) => setImmediate(r));

test('startState: the server alone says logged in or out', async () => {
  assert.equal(await startState(async () => ({ loggedIn: true })), 'in');
  assert.equal(await startState(async () => ({ loggedIn: false })), 'out');
});

test('startState: no answer, a nonsense answer or an error without a status is offline; a 401 is out', async () => {
  assert.equal(await startState(async () => null), 'offline');
  assert.equal(await startState(async () => ({ loggedIn: 'yes' }) as never), 'offline');
  assert.equal(await startState(async () => ({}) as never), 'offline');
  assert.equal(await startState(async () => { throw new Error('network'); }), 'offline');
  assert.equal(await startState(async () => { throw Object.assign(new Error('x'), { status: 500 }); }), 'offline');
  assert.equal(await startState(async () => { throw Object.assign(new Error('x'), { status: 401 }); }), 'out');
});

test('startState: no answer within waitMs is offline, and a late answer is ignored', async () => {
  let answer!: (v: { loggedIn: boolean }) => void;
  const late = new Promise<{ loggedIn: boolean }>((r) => { answer = r; });
  assert.equal(await startState(() => late, 10), 'offline');
  answer({ loggedIn: true });
  await tick();
});

test('report(false) makes lost() true and tells subscribers once; a repeat tells nobody; report(true) clears it', (t) => {
  t.after(() => connection.report(true));
  let calls = 0;
  const off = connection.subscribe(() => { calls++; });
  t.after(off);
  assert.equal(connection.lost(), false);
  connection.report(true);
  assert.equal(calls, 0);
  connection.report(false);
  assert.equal(connection.lost(), true);
  assert.equal(calls, 1);
  connection.report(false);
  assert.equal(calls, 1);
  connection.report(true);
  assert.equal(connection.lost(), false);
  assert.equal(calls, 2);
});

test('an unsubscribed function is never called', (t) => {
  t.after(() => connection.report(true));
  let calls = 0;
  connection.subscribe(() => { calls++; })();
  connection.report(false);
  connection.report(true);
  assert.equal(calls, 0);
});

test('retryWhileLost asks nothing while the connection is not lost', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let probes = 0;
  const stop = retryWhileLost(async () => { probes++; }, 100, 1000);
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(probes, 0);
  stop();
});

test('retryWhileLost probes once per everyMs while lost, and stops by itself when the server is reached', async (t) => {
  t.after(() => connection.report(true));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  connection.report(false);
  let probes = 0;
  const stop = retryWhileLost(async () => { probes++; }, 100, 1000);
  t.after(stop);
  t.mock.timers.tick(99);
  await tick();
  assert.equal(probes, 0);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(probes, 1);
  t.mock.timers.tick(100);
  await tick();
  assert.equal(probes, 2);
  connection.report(true);
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(probes, 2);
});

test('it starts asking again when the connection is lost later', async (t) => {
  t.after(() => connection.report(true));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let probes = 0;
  const stop = retryWhileLost(async () => { probes++; }, 100, 1000);
  t.after(stop);
  connection.report(false);
  t.mock.timers.tick(100);
  await tick();
  assert.equal(probes, 1);
});

test('a probe that never answers is given up after waitMs and the next one still happens', async (t) => {
  t.after(() => connection.report(true));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  connection.report(false);
  let probes = 0;
  const stop = retryWhileLost(() => { probes++; return never(); }, 100, 500);
  t.after(stop);
  t.mock.timers.tick(100);
  await tick();
  assert.equal(probes, 1);
  t.mock.timers.tick(500); // given up
  await tick();
  t.mock.timers.tick(100);
  await tick();
  assert.equal(probes, 2);
});

test('a probe that rejects does not end the retrying', async (t) => {
  t.after(() => connection.report(true));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  connection.report(false);
  let probes = 0;
  const stop = retryWhileLost(async () => { probes++; throw new Error('down'); }, 100, 500);
  t.after(stop);
  for (let i = 1; i <= 3; i++) {
    t.mock.timers.tick(100);
    await tick();
    assert.equal(probes, i);
  }
});

test('the stop function ends the retrying, even while a probe waits', async (t) => {
  t.after(() => connection.report(true));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  connection.report(false);
  let probes = 0;
  const stop = retryWhileLost(() => { probes++; return never(); }, 100, 500);
  t.mock.timers.tick(100);
  await tick();
  assert.equal(probes, 1);
  stop();
  t.mock.timers.tick(5000);
  await tick();
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(probes, 1);
});
