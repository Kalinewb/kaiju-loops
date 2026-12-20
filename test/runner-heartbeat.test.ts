// What the runner does when the server tells it to stop a job, when its heartbeat does not get through, when a job
// fails on the runner itself, and when the server refuses a result. The server is real (over HTTP); a thin fetch in
// front of it plays the part of the network and of a server that answers badly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type Hook = (path: string, init: RequestInit | undefined) => Response | undefined | Promise<Response | undefined>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');

async function world(adapter: ProviderAdapter, o: { seed?: boolean } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: { path: string; body: any }[] = [];
  const hooks: { before?: Hook } = {};
  const net: typeof fetch = async (input, init) => {
    const path = tail(String(input));
    let body: any; try { body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined; } catch { /* a text body */ }
    calls.push({ path, body });
    const early = await hooks.before?.(path, init);
    return early ?? fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  if (o.seed !== false) seedProject(s.db, machineId, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  const count = (p: string) => calls.filter((c) => c.path === p).length;
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, runner, calls, hooks, count, close };
}

/** A provider that waits until it is told to stop (or is let go), and says whether it was stopped. */
function waiting() {
  const seen = { started: null as null | (() => void), stoppedBy: null as null | AbortSignal, release: () => {}, aborted: false };
  const began = new Promise<void>((r) => { seen.started = r; });
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run) {
      seen.stoppedBy = run.signal;
      await new Promise<void>((done) => { seen.release = done; run.signal.addEventListener('abort', () => { seen.aborted = true; done(); }, { once: true }); seen.started?.(); });
      return { state: run.signal.aborted ? 'aborted' : 'ok', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 };
    },
  };
  return { adapter, seen, began };
}

const throwing = (message: string): ProviderAdapter => ({ ...fakeAdapter, async run() { throw new Error(message); } });
const finishes = (w: { calls: { path: string; body: any }[] }) => w.calls.filter((c) => c.path.endsWith('/finish')).map((c) => c.body);

test('a stop command from the server aborts that job, and the job ends', async (t) => {
  const { adapter, seen, began } = waiting();
  const w = await world(adapter); t.after(w.close);
  const job = await w.runner.claimOne(); assert.ok(job);
  await began;
  const jobId = one<{ id: string }>(w.s.db, 'SELECT id FROM jobs').id;
  w.hooks.before = (path) => (path === 'heartbeat' ? json(200, { commands: [{ type: 'stop', job_id: jobId, why: 'The owner stopped it.' }] }) : undefined);
  assert.equal(seen.aborted, false);
  await w.runner.beat();
  assert.equal(seen.stoppedBy?.aborted, true, 'the job\'s signal was aborted');
  await job.done;
  await w.runner.idle();
  assert.equal(one<{ state: string }>(w.s.db, 'SELECT state FROM jobs').state !== 'running', true, 'the job is no longer running');
});

test('a stop command for a job this runner does not have does nothing', async (t) => {
  const { adapter, seen, began } = waiting();
  const w = await world(adapter); t.after(w.close);
  const job = await w.runner.claimOne(); assert.ok(job);
  await began;
  w.hooks.before = (path) => (path === 'heartbeat' ? json(200, { commands: [{ type: 'stop', job_id: 'no-such-job', why: 'Not ours.' }] }) : undefined);
  await w.runner.beat();
  assert.equal(seen.stoppedBy?.aborted, false, 'the running job was left alone');
  seen.release(); await job.done;
});

test('when the heartbeat cannot reach the server the runner says hello again before it claims', async (t) => {
  const w = await world(waiting().adapter, { seed: false }); t.after(w.close);
  assert.equal(await w.runner.claimOne(), null);
  assert.equal(w.count('hello'), 1);
  assert.equal(await w.runner.claimOne(), null);
  assert.equal(w.count('hello'), 1, 'a connected runner does not say hello again');
  w.hooks.before = (path) => { if (path === 'heartbeat') throw new TypeError('fetch failed'); return undefined; };
  await w.runner.beat();
  w.hooks.before = undefined;
  assert.equal(await w.runner.claimOne(), null);
  assert.equal(w.count('hello'), 2, 'it said hello again');
});

test('another heartbeat error is logged and the runner stays connected', async (t) => {
  const w = await world(waiting().adapter, { seed: false }); t.after(w.close);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  await w.runner.claimOne();
  w.hooks.before = (path) => (path === 'heartbeat' ? json(500, { error: 'The server broke.' }) : undefined);
  await w.runner.beat();
  assert.deepEqual(logged, ['heartbeat: The server broke.']);
  w.hooks.before = undefined;
  await w.runner.claimOne();
  assert.equal(w.count('hello'), 1, 'no new hello: the runner is still connected');
});

test('when the runner itself fails at a job it still reports: the error, a line in the job log, and an environment failure', async (t) => {
  const w = await world(throwing('Cannot write /srv/runner/secret/place: disk full')); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true);
  const sent = finishes(w);
  assert.deepEqual(sent, [{ error: 'Cannot write /srv/runner/secret/place: disk full' }]);
  const job = one<{ id: string; state: string }>(w.s.db, 'SELECT id, state FROM jobs');
  assert.equal(job.state, 'failed');
  const log = readFileSync(join(w.s.dir, 'logs', job.id, 'job.log'), 'utf8');
  assert.match(log, /runner error: Cannot write \/srv\/runner\/secret\/place: disk full/);
  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'env_failed'); assert.equal(a.counted, 0); assert.match(a.fail_tech, /disk full/); assert.ok(a.fail_plain);
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  assert.ok(readdirSync(join(w.s.dir, 'logs')).includes(job.id));
});

test('when the server answers 400 to a result the runner sends one more finish that says so, and does not throw', async (t) => {
  const w = await world(fakeAdapter); t.after(w.close);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  let refused = false;
  w.hooks.before = (path) => {
    if (path.endsWith('/finish') && !refused) { refused = true; return json(400, { error: 'The result has no head.' }); }
    return undefined;
  };
  assert.equal(await w.runner.runOnce(), true);
  const sent = finishes(w);
  assert.equal(sent.length, 2);
  assert.ok('result' in sent[0]);
  assert.deepEqual(sent[1], { error: "The server refused this runner's result: The result has no head." });
  assert.ok(logged.some((l) => /reporting job .*The result has no head\./.test(l)));
  assert.equal(one<any>(w.s.db, 'SELECT outcome FROM attempts').outcome, 'env_failed', 'the job ended instead of waiting for its lease');
});

test('another refusal is logged only: nothing more is sent and nothing throws', async (t) => {
  const w = await world(fakeAdapter); t.after(w.close);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...a: unknown[]) => { logged.push(a.join(' ')); });
  w.hooks.before = (path) => (path.endsWith('/finish') ? json(409, { error: 'Not yours any more.' }) : undefined);
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(finishes(w).length, 1);
  assert.ok(logged.some((l) => /Not yours any more\./.test(l)));
});

test('a 400 on a finish that already is an error is not sent again', async (t) => {
  const w = await world(throwing('Something broke.')); t.after(w.close);
  t.mock.method(console, 'error', () => {});
  w.hooks.before = (path) => (path.endsWith('/finish') ? json(400, { error: 'Bad.' }) : undefined);
  assert.equal(await w.runner.runOnce(), true);
  assert.equal(finishes(w).length, 1);
});

test('a finish that cannot reach the server is kept in the spool, not thrown', async (t) => {
  const w = await world(fakeAdapter); t.after(w.close);
  w.hooks.before = (path) => { if (path.endsWith('/finish')) throw new TypeError('fetch failed'); return undefined; };
  assert.equal(await w.runner.runOnce(), true);
  assert.ok(w.runner.client.pending() >= 1, 'the result waits in the spool');
  assert.equal(finishes(w).length, 1, 'no second finish');
});
