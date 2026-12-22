// A deploy job counts as a test run for the runner's job slots and is run without a role (so nothing reads `payload.role`
// and no provider is looked up). The server is real (over HTTP); a thin fetch in front of it answers the first claim with a
// canned deploy job, so that the runner's side is judged alone. The job's finish is held back until the test lets it go,
// so the job is surely active when the next claim is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';
import type { DeployPayload } from '../shared/runner-api.ts';

type Hook = (path: string, init: RequestInit | undefined) => Response | undefined | Promise<Response | undefined>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');

async function world(adapter: ProviderAdapter) {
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
  const runner = new Runner(config);
  const count = (p: string) => calls.filter((c) => c.path === p).length;
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, runner, calls, hooks, count, close, remote };
}


type Claim = { free_engineer_slots: number; free_test_slots: number };
const finishes = (w: { calls: { path: string; body: any }[] }) => w.calls.filter((c) => c.path.endsWith('/finish'));

/** Answers the first claim with a canned deploy job, any later claim with nothing, and the job's own calls itself. */
function cannedDeploy(w: Awaited<ReturnType<typeof world>>, payload: DeployPayload) {
  let first = true;
  let release: () => void = () => {};
  const gate = new Promise<void>((done) => { release = done; });
  w.hooks.before = async (path) => {
    if (path === 'claim') {
      if (!first) return json(200, { job: null });
      first = false;
      return json(200, { job: { id: 'deploy-job-1', lease_until: Date.now() + 120_000, payload } });
    }
    if (path === 'heartbeat') return json(200, { commands: [] });
    if (path.startsWith('jobs/deploy-job-1/')) {
      if (path.endsWith('/finish')) { await gate; return json(200, { ok: true, ignored: false }); }
      return json(200, { ok: true });
    }
    return undefined;
  };
  // A failed assertion must not leave the job waiting: closing the world lets it go first.
  const close = w.close;
  w.close = async () => { release(); await close(); };
  return release;
}

const project = (repo_url: string) => ({ id: 'p1', key: 'N', name: 'Project', repo_url, main_branch: 'main' });

test('a running deploy job uses a test slot and no engineer slot, ends done, and both slots are back', async (t) => {
  const w = await world(fakeAdapter); t.after(() => w.close());
  const sha = pushCommit(w.remote.remote, { a: 'one\n' }, 'Green');
  const claims = () => w.calls.filter((c) => c.path === 'claim').map((c) => c.body as Claim);
  const release = cannedDeploy(w, { kind: 'deploy', project: project(w.remote.remote), sha, config: { every: 0, branches: ['deploy'] }, state: null, suite: 'passed' });
  const job = await w.runner.claimOne(); assert.ok(job);
  assert.equal(claims()[0].free_test_slots, 1);
  // While it runs, the next claim has no test slot and every engineer slot.
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(claims()[1], { free_engineer_slots: 1, free_test_slots: 0 });
  release();
  await job.done;
  const sent = finishes(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.error, undefined);
  assert.equal(sent[0].body.result.outcome, 'done');
  assert.equal(sent[0].body.result.state.sha, sha);
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(claims()[2], { free_engineer_slots: 1, free_test_slots: 1 });
});

test('a deploy job whose remote cannot be reached is finished not_run, and both slots are back', async (t) => {
  const w = await world(fakeAdapter); t.after(() => w.close());
  const missing = join(tempDir('vibmngr-deploy-missing-'), 'nowhere.git');
  const release = cannedDeploy(w, { kind: 'deploy', project: project(missing), sha: 'b'.repeat(40), config: { every: 0 }, state: null, suite: 'passed' });
  const job = await w.runner.claimOne(); assert.ok(job);
  release();
  await job.done;
  const sent = finishes(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.error, undefined);
  assert.equal(sent[0].body.result.outcome, 'not_run');
  assert.equal(typeof sent[0].body.result.detail, 'string');
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.calls.filter((c) => c.path === 'claim').map((c) => c.body).at(-1), { free_engineer_slots: 1, free_test_slots: 1 });
});
