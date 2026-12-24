// A merge needs no place on a computer: with every engineer and test place taken, the runner still asks, and the server
// hands out a queued merge and nothing else. A real runner and server over HTTP, with the fake provider.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import type { ClaimRequest } from '../shared/runner-api.ts';
import { addTask, all, one, seedProject } from './helpers/engine.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const TASKS = [1, 2, 3, 4];
const FULL = { free_engineer_slots: 0, free_test_slots: 0 };

async function until(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The fake provider, but each run stays at work until the test lets it finish (or its job is stopped). */
function held() {
  const runs: { signal: AbortSignal; finish: () => void }[] = [];
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(run) {
      await new Promise<void>((finish) => {
        runs.push({ signal: run.signal, finish });
        if (run.signal.aborted) finish(); else run.signal.addEventListener('abort', () => finish(), { once: true });
      });
      return fakeAdapter.run(run);
    },
  };
  return { adapter, runs };
}

/**
 * A server with four ready tasks on different files and a runner with one engineer place and one test place. Task n's
 * test run waits until `pass(n)`. A push to the repository, and so a merge, waits until `letMerge()`.
 */
async function world(t: TestContext) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-full-home-');
  const signs = tempDir('vibmngr-full-signs-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const claims: ClaimRequest[] = [];
  const net: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/claim')) claims.push(JSON.parse(String(init?.body)) as ClaimRequest);
    return fetch(input, init);
  };
  const provider = held();
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: provider.adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([provider.adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;

  const gate = (n: number) => join(signs, `pass-${n}`);
  const task = (n: number) => ({
    files: [`n${n}.txt`], checks: [{ cmd: `while [ ! -f '${gate(n)}' ]; do sleep 0.05; done`, expect: 'exit0' }],
    body: `Make n${n}.txt.\nFAKE-SCRIPT: ${JSON.stringify({ files: [{ path: `n${n}.txt`, content: 'built\n' }], commit: `Add n${n}.txt` })}`,
  });
  seedProject(s.db, machineId, { ...task(1), repoUrl: remote.remote, engineersMax: TASKS.length });
  for (const n of TASKS.slice(1)) addTask(s.db, `N-${n}`, n, task(n));

  // The repository holds every push open until the test lets it through (or for 20 s, so a broken test cannot hang).
  const mergeGo = join(signs, 'merge-go');
  writeFileSync(join(remote.remote, 'hooks', 'pre-receive'),
    `#!/bin/sh\ni=0\nwhile [ ! -e '${mergeGo}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done\nexit 0\n`, { mode: 0o755 });
  const letMerge = () => writeFileSync(mergeGo, '');

  const runner = new Runner(config);
  await s.login();
  /** Saves the computer's numbers the way the owner's screens do, and lets the runner hear of them. */
  const save = async (engineers: number, tests: number) => {
    const r = await s.call('PATCH', `/api/machines/${machineId}`, { engineer_slots: engineers, test_slots: tests });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await runner.beat();
  };
  t.after(async () => {
    letMerge();
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); rmSync(signs, { recursive: true, force: true }); s.close();
  });

  const claim = async (kind: string, taskId: string) => {
    const job = await runner.claimOne();
    assert.ok(job, `a ${kind} job for ${taskId} is handed out`);
    assert.equal(job.kind, kind);
    assert.equal(all(s.db, "SELECT 1 FROM jobs WHERE state='leased' AND kind=? AND task_id=?", kind, taskId).length, 1, `${kind} of ${taskId}`);
    return job;
  };
  /** Claims a job that runs the provider, and waits until the provider is at work on it. */
  const engineer = async (kind: 'build' | 'review', taskId: string) => {
    const before = provider.runs.length;
    const job = await claim(kind, taskId);
    await until(() => provider.runs.length > before, `the ${kind} of ${taskId} did not start`);
    return { job, run: provider.runs[before]! };
  };
  const finish = async (work: Awaited<ReturnType<typeof engineer>>) => { work.run.finish(); await work.job.done; };
  const state = (kind: string, taskId: string) => one<{ state: string } | undefined>(s.db, 'SELECT state FROM jobs WHERE kind=? AND task_id=?', kind, taskId)?.state;
  const stage = (taskId: string) => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', taskId).stage;
  return { s, remote, runner, claims, save, claim, engineer, finish, state, stage, letMerge, pass: (n: number) => writeFileSync(gate(n), '') };
}

/** N-1 and N-2 are built, and their test runs are waiting. */
async function twoBuilt(w: Awaited<ReturnType<typeof world>>) {
  await w.save(1, 0);
  for (const id of ['N-1', 'N-2']) await w.finish(await w.engineer('build', id));
}

/** N-1 has passed its tests and its review, so its merge is queued. */
async function mergeQueued(w: Awaited<ReturnType<typeof world>>) {
  await w.save(1, 0);
  await w.finish(await w.engineer('build', 'N-1'));
  await w.save(1, 1);
  w.pass(1);
  await (await w.claim('checks', 'N-1')).done;
  await w.finish(await w.engineer('review', 'N-1'));
  assert.equal(w.state('merge', 'N-1'), 'queued');
}

test('with the engineer place and the test place in use, a queued merge is still claimed, one at a time', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await twoBuilt(w);
  // Two engineers for a moment, so that a build runs beside the review whose end queues the merge.
  await w.save(2, 1);
  w.pass(1);
  await (await w.claim('checks', 'N-1')).done;
  const tests = await w.claim('checks', 'N-2');
  const review = await w.engineer('review', 'N-1');
  const build = await w.engineer('build', 'N-3');
  await w.save(1, 1);
  await w.finish(review);
  assert.equal(w.state('merge', 'N-1'), 'queued');

  const merge = await w.claim('merge', 'N-1');
  assert.deepEqual(w.claims.at(-1), FULL, 'it was asked for with no place free');

  const asked = w.claims.length;
  assert.equal(await w.runner.claimOne(), null);
  assert.equal(await w.runner.claimOne(), null);
  assert.equal(w.claims.length, asked, 'a full computer does not ask again while a merge runs');

  w.letMerge();
  await merge.done;
  assert.equal(w.state('merge', 'N-1'), 'done');
  assert.equal(w.stage('N-1'), 'merged');
  assert.equal(sh(w.remote.remote, 'show', 'main:n1.txt'), 'built');
  assert.equal(w.state('build', 'N-3'), 'leased', 'the build goes on');
  assert.equal(w.state('checks', 'N-2'), 'leased', 'the test run goes on');
  assert.equal(build.job.abort.signal.aborted, false); assert.equal(build.run.signal.aborted, false);
  assert.equal(tests.abort.signal.aborted, false);

  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.claims.slice(asked), [FULL], 'after the merge has ended it asks again');
});

test('a full computer with no merge queued is given nothing: the ready task and the queued test run wait', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await twoBuilt(w);
  await w.save(1, 1);
  await w.claim('checks', 'N-1');
  await w.engineer('build', 'N-3');
  const jobs = () => all(w.s.db, 'SELECT id, state FROM jobs ORDER BY id');
  const before = jobs();

  const asked = w.claims.length;
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.claims.slice(asked), [FULL]);
  assert.deepEqual(jobs(), before, 'no job was made or handed out');
  assert.equal(w.state('checks', 'N-2'), 'queued');
  assert.equal(w.stage('N-4'), 'ready');
});

test('a computer with a free place asks as before, also while a merge runs', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await mergeQueued(w);
  const merge = await w.claim('merge', 'N-1');

  await w.engineer('build', 'N-2');
  assert.deepEqual(w.claims.at(-1), { free_engineer_slots: 1, free_test_slots: 1 }, 'a merge takes no place');
  const asked = w.claims.length;
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.claims.slice(asked), [{ free_engineer_slots: 0, free_test_slots: 1 }], 'one place is still free, so it asks');
  assert.equal(w.state('merge', 'N-1'), 'leased', 'the merge was still running all along');

  w.letMerge();
  await merge.done;
  assert.equal(w.stage('N-1'), 'merged');
});
