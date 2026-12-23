// Stopping and starting a runner: a job that is being handed out while stop() runs is ended and reported before stop()
// resolves, no claim is sent after it, and a start clears the folders that a killed start talk left. The server is real
// (over HTTP); a thin fetch in front of it can hold back an answer the server has already given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** A provider that waits until its job is stopped. It ends at once when the job is stopped already. */
function waiting() {
  const seen = { running: 0, starts: 0, stopped: 0 };
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run) {
      seen.starts++; seen.running++;
      await new Promise<void>((done) => {
        if (run.signal.aborted) done(); else run.signal.addEventListener('abort', () => done(), { once: true });
      });
      seen.running--; seen.stopped++;
      return { state: 'aborted', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 };
    },
  };
  return { adapter, seen };
}

/** Holds one answer back: `held` resolves when the answer is here, and `release` lets it through. */
function gate() {
  let arrived: () => void = () => {};
  let release: () => void = () => {};
  const held = new Promise<void>((done) => { arrived = done; });
  const open = new Promise<void>((done) => { release = done; });
  return { held, release, wait: () => { arrived(); return open; } };
}

async function world(o: { seed?: boolean } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Every request sent; `status` is set once the real server has answered it. */
  const calls: { path: string; status?: number }[] = [];
  const hooks: { send?: (path: string) => void; answer?: (path: string, res: Response) => Promise<void> } = {};
  const net: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/api/runner/', '');
    const call: (typeof calls)[number] = { path };
    calls.push(call);
    hooks.send?.(path);
    const res = await fetch(input, init);
    call.status = res.status;
    await hooks.answer?.(path, res);
    return res;
  };
  const provider = waiting();
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([provider.adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  if (o.seed !== false) seedProject(s.db, machineId, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  const gates: ReturnType<typeof gate>[] = [];
  const hold = () => { const g = gate(); gates.push(g); return g; };
  const close = async () => {
    for (const g of gates) g.release(); // a case that failed must not leave the runner waiting
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  const sent = (path: string) => calls.filter((c) => c.path === path).length;
  return { s, runner, home, calls, hooks, hold, sent, provider, close };
}

/** Looks again and again until `ready` holds, and fails after the deadline. */
async function until(ready: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ready()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const jobs = (w: { s: ReturnType<typeof setup> }) => all<{ id: string; state: string }>(w.s.db, 'SELECT id, state FROM jobs');

/** What holds at the moment stop() resolves for the one job there was. */
function assertEnded(w: Awaited<ReturnType<typeof world>>) {
  const [job, ...more] = jobs(w);
  assert.ok(job && !more.length, 'there was one job');
  assert.notEqual(job.state, 'leased');
  assert.ok(w.calls.some((c) => c.path === `jobs/${job.id}/finish` && c.status === 200), 'its end was reported before stop() resolved');
  assert.equal(w.provider.seen.running, 0, 'the provider was not left running');
  assert.equal(w.provider.seen.stopped, w.provider.seen.starts);
  assert.equal(w.runner.client.pending(), 0);
}

test('a job that arrives after stop() is ended and reported before stop() resolves', async (t) => {
  const w = await world(); t.after(w.close);
  const reply = w.hold();
  w.hooks.answer = async (path, res) => {
    if (path === 'claim' && ((await res.clone().json()) as { job: unknown }).job) await reply.wait();
  };
  w.runner.begin();
  await reply.held;
  assert.deepEqual(jobs(w).map((j) => j.state), ['leased']);
  const stopping = w.runner.stop();
  reply.release();
  await stopping;
  assertEnded(w);
  assert.equal(w.sent('claim'), 1);
});

test('no claim is sent when stop() comes while the runner is saying hello', async (t) => {
  const w = await world(); t.after(w.close);
  const reply = w.hold();
  w.hooks.answer = async (path) => { if (path === 'hello') await reply.wait(); };
  w.runner.begin();
  await reply.held;
  const stopping = w.runner.stop();
  reply.release();
  await stopping;
  assert.equal(w.sent('claim'), 0);
  assert.equal(jobs(w).filter((j) => j.state === 'leased').length, 0);
});

test('a job that is running when stop() is called is ended and reported', async (t) => {
  const w = await world(); t.after(w.close);
  w.runner.begin();
  await until(() => w.provider.seen.starts === 1, 'the provider to be started');
  await w.runner.stop();
  assertEnded(w);
  assert.equal(w.provider.seen.starts, 1);
});

test('a start removes what a killed start talk left, before the first claim', async (t) => {
  const w = await world({ seed: false }); t.after(w.close);
  const left = join(w.home, 'talks', 'left-behind');
  mkdirSync(join(left, 'work'), { recursive: true });
  writeFileSync(join(left, 'work', 'notes.txt'), 'written by the run\n');
  let thereAtClaim: boolean | undefined;
  w.hooks.send = (path) => { if (path === 'claim') thereAtClaim ??= existsSync(left); };
  w.runner.begin();
  await until(() => w.sent('claim') >= 2, 'the runner to claim');
  assert.equal(thereAtClaim, false);
});

test('a runner with no talks folder starts and claims, with nothing to report', async (t) => {
  const w = await world({ seed: false }); t.after(w.close);
  const errors = t.mock.method(console, 'error', () => {});
  assert.equal(existsSync(join(w.home, 'talks')), false);
  w.runner.begin();
  await until(() => w.sent('claim') >= 2, 'the runner to claim');
  assert.equal(errors.mock.callCount(), 0);
});

// Root may remove anything, so there is no folder that will not go.
test('a left-over folder that cannot be removed is reported once and the runner carries on', { skip: process.getuid?.() === 0 }, async (t) => {
  const w = await world({ seed: false });
  const talks = join(w.home, 'talks');
  const stuck = join(talks, 'stuck', 'work');
  const other = join(talks, 'other');
  mkdirSync(stuck, { recursive: true }); mkdirSync(other);
  writeFileSync(join(stuck, 'notes.txt'), 'x');
  writeFileSync(join(other, 'notes.txt'), 'x');
  chmodSync(talks, 0o500); // nothing in it can be unlinked, whatever is opened further down
  t.after(async () => { chmodSync(talks, 0o700); await w.close(); });
  const errors = t.mock.method(console, 'error', () => {});
  w.runner.begin();
  await until(() => w.sent('claim') >= 3, 'the loop to claim again and again');
  assert.equal(errors.mock.callCount(), 2, 'one report for each folder that stays');
  for (const call of errors.mock.calls) assert.match(String(call.arguments[0]), /old talk folders/);
  assert.equal(existsSync(join(other, 'notes.txt')), false, 'the other folder is emptied all the same');
});
