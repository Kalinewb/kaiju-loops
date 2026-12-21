// A batch job (the whole suite on one main-line commit) counts as a test run for the runner's job slots, is run without a
// role, and is finished with a BatchResult. The server is real (over HTTP); a thin fetch in front of it answers the first
// claim with a canned batch job, because the server does not hand batch jobs out yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';
import type { BatchPayload } from '../shared/runner-api.ts';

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

/** Answers the first claim with a canned batch job, any later claim with nothing, and the batch job's own calls itself. */
function cannedBatch(w: Awaited<ReturnType<typeof world>>, cmd: string) {
  const payload: BatchPayload = {
    kind: 'batch', batch_id: 'b1', project: { id: 'p1', key: 'N', name: 'Project', repo_url: w.remote.remote, main_branch: 'main' },
    sha: w.remote.seed, checks: [{ cmd, expect: 'exit0' }], timeout_s: 20,
  };
  let first = true;
  w.hooks.before = (path) => {
    if (path === 'claim') {
      if (!first) return json(200, { job: null });
      first = false;
      return json(200, { job: { id: 'batch-job-1', lease_until: Date.now() + 120_000, payload } });
    }
    if (path === 'heartbeat') return json(200, { commands: [] });
    if (path.startsWith('jobs/batch-job-1/')) return path.endsWith('/finish') ? json(200, { ok: true, ignored: false }) : json(200, { ok: true });
    return undefined;
  };
}

test('a running batch job uses a test slot and no engineer slot, and ends green with both slots back', async (t) => {
  const w = await world(fakeAdapter); t.after(w.close);
  const gate = join(tempDir('vibmngr-batch-gate-'), 'go');
  cannedBatch(w, `while [ ! -f ${gate} ]; do sleep 0.05; done`);
  const claims = () => w.calls.filter((c) => c.path === 'claim').map((c) => c.body as Claim);
  const batch = await w.runner.claimOne(); assert.ok(batch);
  assert.equal(claims()[0].free_test_slots, 1);
  // While the batch runs, the next claim has no test slot and every engineer slot.
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(claims()[1], { free_engineer_slots: 1, free_test_slots: 0 });
  writeFileSync(gate, '');
  await batch.done;
  const sent = finishes(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.error, undefined);
  assert.equal(sent[0].body.result.outcome, 'green');
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(claims()[2], { free_engineer_slots: 1, free_test_slots: 1 });
});

test('a batch job with a failing command is finished red naming that command, and the slots are free again', async (t) => {
  const w = await world(fakeAdapter); t.after(w.close);
  cannedBatch(w, 'exit 5');
  const batch = await w.runner.claimOne(); assert.ok(batch);
  await batch.done;
  const sent = finishes(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.result.outcome, 'red');
  assert.deepEqual(sent[0].body.result.failures, [{ cmd: 'exit 5', expect: 'exit0', exit: 5 }]);
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.calls.filter((c) => c.path === 'claim').map((c) => c.body).at(-1), { free_engineer_slots: 1, free_test_slots: 1 });
});
