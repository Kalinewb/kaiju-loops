// What the runner's loop (begin()) does while the server is away, as it is on every release: it keeps going, says hello
// again when the server is back, and claims. The server is real (over HTTP); a thin fetch in front of it plays the part
// of a server that is down or answers badly. Nothing here waits a fixed time: each case polls what the runner did, up to a limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { words } from '../shared/words.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type Hook = (path: string, init: RequestInit | undefined) => Response | undefined | Promise<Response | undefined>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');
const away = () => { throw new TypeError('fetch failed'); };

async function world(o: { seed?: boolean; pollMs?: number } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: { path: string }[] = [];
  const hooks: { before?: Hook } = {};
  const net: typeof fetch = async (input, init) => {
    const path = tail(String(input));
    calls.push({ path });
    const early = await hooks.before?.(path, init);
    return early ?? fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: o.pollMs ?? 20, fetch: net,
    adapters: registryOf([fakeAdapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  if (o.seed) seedProject(s.db, machineId, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  const count = (p: string) => calls.filter((c) => c.path === p).length;
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, runner, calls, hooks, count, close };
}
type World = Awaited<ReturnType<typeof world>>;

/** Polls (20 ms apart, 30 s at most) until the condition holds, and fails with what it was waiting for if it never does. */
async function until(what: string, cond: () => boolean) {
  for (let i = 0; i < 1500 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond(), `gave up waiting until ${what}`);
}

/** The server is away for the first `times` calls to `path`; on the last of them the hook removes itself, so the world is exact. */
function awayFor(w: World, path: string, times: number) {
  const seen = { failed: 0, helloAtLastFailure: -1, claimAtLastFailure: -1 };
  w.hooks.before = (p) => {
    if (p !== path) return undefined;
    seen.failed++;
    if (seen.failed >= times) { w.hooks.before = undefined; seen.helloAtLastFailure = w.count('hello'); seen.claimAtLastFailure = w.count('claim'); }
    return away();
  };
  return seen;
}

/** A listener for the failures that would otherwise end the process quietly. */
function watchProcess(t: { after(fn: () => void): void }) {
  const lost: unknown[] = [];
  const onLost = (e: unknown) => { lost.push(e); };
  process.on('unhandledRejection', onLost); process.on('uncaughtException', onLost);
  t.after(() => { process.off('unhandledRejection', onLost); process.off('uncaughtException', onLost); });
  return lost;
}

test('the loop keeps going while claims cannot reach the server: it tries the claim again and again', async (t) => {
  const lost = watchProcess(t);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const w = await world(); t.after(w.close);
  const seen = awayFor(w, 'claim', 3);
  w.runner.begin();
  await until('the claim has been refused three times', () => seen.failed >= 3);
  await until('the claim is tried again after the failures', () => w.count('claim') > seen.claimAtLastFailure);
  assert.ok(w.count('claim') >= 4, 'three that failed and at least one after');
  assert.equal(w.count('hello'), 4, 'every failure made the runner say hello again before its next claim');
  assert.deepEqual(lost, [], 'nothing was thrown out of the loop');
  assert.deepEqual(logged, [], 'a server that is away is not an error to log');
});

test('the loop keeps going while hello cannot reach the server, and does not claim until hello has gone through', async (t) => {
  const lost = watchProcess(t);
  t.mock.method(console, 'error', () => {});
  const w = await world(); t.after(w.close);
  const seen = awayFor(w, 'hello', 3);
  w.runner.begin();
  await until('hello has failed three times', () => seen.failed >= 3);
  assert.equal(w.count('claim'), 0, 'no claim without a hello');
  await until('hello is tried again after the failures and a claim follows', () => w.count('hello') > seen.helloAtLastFailure && w.count('claim') > 0);
  assert.deepEqual(lost, []);
});

test('when the server is back the runner says hello once more, then claims, and the job is built and finished', async (t) => {
  const lost = watchProcess(t);
  t.mock.method(console, 'error', () => {});
  const w = await world({ seed: true }); t.after(w.close);
  const claims = awayFor(w, 'claim', 2);
  w.runner.begin();
  await until('the claim has been refused twice', () => claims.failed >= 2);
  const helloBefore = claims.helloAtLastFailure;
  await until('the job is finished', () => w.calls.some((c) => c.path.endsWith('/finish')));
  await w.runner.idle();
  assert.equal(w.count('hello'), helloBefore + 1, 'it said hello once more, not on every poll');
  assert.ok(w.count('claim') > claims.claimAtLastFailure, 'and then it claimed');
  const jobs = all<{ kind: string; state: string }>(w.s.db, 'SELECT kind, state FROM jobs ORDER BY created_at, rowid');
  assert.equal(jobs[0]?.kind, 'build');
  assert.equal(jobs[0]?.state, 'done', 'the seeded job was built and finished');
  assert.deepEqual(lost, []);
});

test('after hello was refused too, the next hello that goes through is followed by a claim and the seeded job is finished', async (t) => {
  const lost = watchProcess(t);
  t.mock.method(console, 'error', () => {});
  const w = await world({ seed: true }); t.after(w.close);
  const seen = awayFor(w, 'hello', 3);
  w.runner.begin();
  await until('hello has failed three times', () => seen.failed >= 3);
  await until('the job is finished', () => w.calls.some((c) => c.path.endsWith('/finish')));
  await w.runner.idle();
  assert.equal(w.count('hello'), seen.helloAtLastFailure + 1, 'one hello after the last failure');
  assert.equal(one<{ state: string }>(w.s.db, "SELECT state FROM jobs WHERE kind='build'").state, 'done');
  assert.deepEqual(lost, []);
});

test('an answer that refuses is logged and the loop goes on; a refused token is said once; a server that is away is not logged', async (t) => {
  const lost = watchProcess(t);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  const w = await world(); t.after(w.close);
  let n = 0;
  w.hooks.before = (path) => {
    if (path !== 'claim') return undefined;
    n++;
    if (n <= 2) return json(500, { error: 'The server broke.' });
    if (n <= 4) return json(401, { error: 'This machine is not known.' });
    if (n <= 6) return away();
    return undefined;
  };
  w.runner.begin();
  await until('the loop has made the seventh claim', () => w.count('claim') >= 7);
  assert.deepEqual(logged, ['The server broke.', 'The server broke.', words('runner_token_refused').plain], 'each other refusal was logged, and the refused token once');
  assert.deepEqual(lost, []);
});

test('stop() ends the loop at once even while it waits after a failure', async (t) => {
  const lost = watchProcess(t);
  t.mock.method(console, 'error', () => {});
  // With this poll time the wait after a failure is 30 seconds (the longest it can be), so a wait that stop() did not cut cannot pass unnoticed.
  const w = await world({ pollMs: 60_000 }); t.after(w.close);
  w.hooks.before = (path) => (path === 'claim' ? away() : undefined);
  w.runner.begin();
  await until('the first claim has failed', () => w.count('claim') >= 1);
  await new Promise<void>((r) => setImmediate(r)); // the loop's catch runs in the same turn as the failure; this lets it reach its wait
  const started = Date.now();
  await w.runner.stop();
  assert.ok(Date.now() - started < 5000, `stop() took ${Date.now() - started} ms; the wait was not cut`);
  assert.equal(w.count('claim'), 1, 'the loop did not try again after it was stopped');
  assert.deepEqual(lost, []);
});
