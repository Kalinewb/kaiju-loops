// What the runner's own loop wires together: the heartbeat timer, the engineer slot a review or role job holds, and the
// pruning of old attempt refs at start. The server is real (over HTTP). For the review and role jobs a thin fetch in front
// of it answers the first claim with a canned job, so that the runner's side is judged alone.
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
import { KEEP_ATTEMPTS_MS } from '../runner/git.ts';
import type { JobPayload, ReviewPayload, RolePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type Hook = (path: string) => Response | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tail = (url: string) => new URL(url).pathname.replace('/api/runner/', '');

async function world(adapter: ProviderAdapter, o: { seed?: boolean; heartbeatMs?: number } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Every request sent; `status` is set once the real server has answered it. */
  const calls: { path: string; body: any; status?: number }[] = [];
  const hooks: { before?: Hook } = {};
  const net: typeof fetch = async (input, init) => {
    const path = tail(String(input));
    let body: any; try { body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined; } catch { /* a text body */ }
    const call: (typeof calls)[number] = { path, body };
    calls.push(call);
    const early = hooks.before?.(path);
    if (early) return early;
    const res = await fetch(input, init);
    call.status = res.status;
    return res;
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  if (o.heartbeatMs !== undefined) config.heartbeatMs = o.heartbeatMs;
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  if (o.seed !== false) seedProject(s.db, machineId, { repoUrl: remote.remote, body: 'Make built.txt.' });
  const runner = new Runner(config);
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, runner, home, remote, calls, hooks, close };
}

/** A provider that waits until the job is stopped or let go. `began` resolves when it has been started. */
function waiting() {
  let started: () => void = () => {};
  const seen = { release: () => {} };
  const began = new Promise<void>((done) => { started = done; });
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run) {
      await new Promise<void>((done) => {
        seen.release = done;
        if (run.signal.aborted) done(); else run.signal.addEventListener('abort', () => done(), { once: true });
        started();
      });
      return { state: run.signal.aborted ? 'aborted' : 'ok', text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 0 };
    },
  };
  return { adapter, seen, began };
}

/** Looks again and again until `ready` holds, and fails after the deadline. */
async function until(ready: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ready()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('while a job runs, the runner sends heartbeats for it on its own, again and again', async (t) => {
  const { adapter, seen, began } = waiting();
  const w = await world(adapter, { heartbeatMs: 20 }); t.after(w.close);
  const job = await w.runner.claimOne(); assert.ok(job);
  await began;
  const jobId = one<{ id: string }>(w.s.db, 'SELECT id FROM jobs').id;
  const beats = () => w.calls.filter((c) => c.path === 'heartbeat' && c.status === 200 && c.body.running.includes(jobId)).length;
  await until(() => beats() >= 3, 'three heartbeats for the running job');
  seen.release(); await job.done;
});

const role = { provider_kind: fakeAdapter.kind, model: null, tier: 'standard', effort: 'medium' } as const;
const project = (repo_url: string) => ({ id: 'p1', key: 'N', name: 'Project', repo_url, main_branch: 'main' });

/** Gives the runner `payload` as its first job and nothing after, then asks what the runner claims with while it runs. */
async function claimWhileRunning(t: { after(fn: () => Promise<void>): void }, payload: (remote: string) => JobPayload) {
  const { adapter, seen, began } = waiting();
  const w = await world(adapter, { seed: false }); t.after(w.close);
  const made = payload(w.remote.remote);
  let first = true;
  w.hooks.before = (path) => {
    if (path === 'claim') {
      const job = first ? { id: 'canned-job', lease_until: Date.now() + 120_000, payload: made } : null;
      first = false;
      return json(200, { job });
    }
    if (path === 'heartbeat') return json(200, { commands: [] });
    if (path.startsWith('jobs/canned-job/')) return json(200, { ok: true, ignored: false });
    return undefined;
  };
  const job = await w.runner.claimOne(); assert.ok(job);
  // A job that ends before its provider is started must fail the case, not leave it waiting.
  await Promise.race([began, job.done.then(() => assert.fail('the job ended before the provider was started'))]);
  assert.equal(await w.runner.claimOne(), null);
  const claims = w.calls.filter((c) => c.path === 'claim').map((c) => c.body);
  assert.equal(claims.length, 2);
  assert.equal(claims[0].free_engineer_slots, 1);
  assert.equal(claims[1].free_engineer_slots, 0);
  seen.release(); await job.done;
}

test('a running review job holds the engineer slot', async (t) => {
  await claimWhileRunning(t, (remote) => {
    const head_sha = pushCommit(remote, { 'built.txt': 'built\n' }, 'The change');
    return {
      kind: 'review', project: project(remote), task: { id: 'N-1', title: 'Task', body: 'Make built.txt.', hint: null, checks: [], files: [], allow_test_edits: false },
      attempt: { id: 'a1', n: 1, branch: 'vibmngr/N-1-1' }, role, base_sha: '', head_sha, max_seconds: 60, max_usd: null,
    } satisfies ReviewPayload;
  });
});

test('a running role job holds the engineer slot', async (t) => {
  await claimWhileRunning(t, (remote) => ({
    kind: 'role', role_name: 'pm', person_id: null, project: project(remote), task: { id: 'N-1', title: 'Task' },
    prompt: 'Look at the task.', schema: { type: 'object' }, role, max_seconds: 60, max_usd: null,
  } satisfies RolePayload));
});

test('starting the runner removes an attempt ref older than the keep time and leaves a recent one', async (t) => {
  const w = await world(fakeAdapter, { seed: false }); t.after(w.close);
  const repo = join(w.home, 'repos', 'p1');
  sh(w.home, 'clone', '-q', '--bare', w.remote.remote, repo);
  const old = `refs/attempts/N-1/${Date.now() - KEEP_ATTEMPTS_MS - 60_000}`;
  const recent = `refs/attempts/N-1/${Date.now() - 60_000}`;
  for (const ref of [old, recent]) sh(repo, 'update-ref', ref, w.remote.seed);
  w.runner.begin();
  // The pruning comes before the first claim, so once a claim is sent it is over.
  await until(() => w.calls.some((c) => c.path === 'claim'), 'the first claim');
  assert.deepEqual(sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/attempts').split('\n'), [recent]);
});
