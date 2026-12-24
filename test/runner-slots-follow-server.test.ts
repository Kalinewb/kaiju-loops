// The numbers of engineers and test runs the owner saves for a computer reach its runner with the answer to hello and to
// the heartbeats, and the runner counts its free room against them. A real runner, over real HTTP, with the fake provider.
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
import { createJoinCode, heartbeat, hello } from '../server/engine/machines.ts';
import type { ClaimRequest } from '../shared/runner-api.ts';
import { T0, addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

const TASKS = [1, 2, 3, 4];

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
 * A server with four ready tasks on different files and a joined computer. Task n's check waits until `pass(n)`, and
 * `save` changes the computer's numbers the way the owner's screens do.
 */
async function world(t: TestContext, adapter: ProviderAdapter = fakeAdapter) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-slots-home-');
  const gates = tempDir('vibmngr-slots-gates-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const claims: ClaimRequest[] = [];
  const net: typeof fetch = async (input, init) => {
    if (String(input).endsWith('/claim')) claims.push(JSON.parse(String(init?.body)) as ClaimRequest);
    return fetch(input, init);
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: adapter.kind, name: 'Test laptop', pollMs: 20, fetch: net,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;

  const gate = (n: number) => join(gates, `pass-${n}`);
  const task = (n: number) => ({
    files: [`n${n}.txt`], checks: [{ cmd: `while [ ! -f ${gate(n)} ]; do sleep 0.05; done`, expect: 'exit0' }],
    body: `Make n${n}.txt.\nFAKE-SCRIPT: ${JSON.stringify({ files: [{ path: `n${n}.txt`, content: 'built\n' }], commit: `Add n${n}.txt` })}`,
  });
  seedProject(s.db, machineId, { ...task(1), repoUrl: remote.remote, engineersMax: TASKS.length });
  for (const n of TASKS.slice(1)) addTask(s.db, `N-${n}`, n, task(n));

  const runners: Runner[] = [];
  const start = () => { const r = new Runner(config); runners.push(r); return r; };
  await s.login();
  const save = async (engineers: number, tests: number) => {
    const r = await s.call('PATCH', `/api/machines/${machineId}`, { engineer_slots: engineers, test_slots: tests });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  t.after(async () => {
    for (const r of runners) await r.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); rmSync(gates, { recursive: true, force: true }); s.close();
  });
  const jobs = (kind: string, state: string) => all(s.db, 'SELECT 1 FROM jobs WHERE kind=? AND state=?', kind, state).length;
  return { s, claims, start, save, jobs, pass: (n: number) => writeFileSync(gate(n), '') };
}

test('a saved number of test runs reaches a running computer, and a lower one stops nothing', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  // Build all four first, with no test runs allowed, so that their checks are waiting.
  await w.save(1, 0);
  const builder = w.start();
  for (const _ of TASKS) assert.equal(await builder.runOnce(), true);
  await builder.stop();
  assert.equal(w.jobs('checks', 'queued'), 4);

  // No engineers from here on, so that the reviews of passed tests are not given out in between.
  await w.save(0, 1);
  const runner = w.start();
  assert.equal(runner.config.testSlots, 1);
  const first = await runner.claimOne(); assert.ok(first);
  assert.equal(await runner.claimOne(), null, 'one test run at once');

  await w.save(0, 2);
  await runner.beat();
  const second = await runner.claimOne(); assert.ok(second, 'the heartbeat brought the new number');
  assert.deepEqual(w.claims.at(-1), { free_engineer_slots: 0, free_test_slots: 1 });
  assert.equal(w.jobs('checks', 'leased'), 2, 'two test runs at the same time');

  await w.save(0, 1);
  await runner.beat();
  const asked = w.claims.length;
  assert.equal(await runner.claimOne(), null);
  assert.deepEqual(w.claims.slice(asked), [{ free_engineer_slots: 0, free_test_slots: 0 }], 'it has no room, and asks once: only a merge could be handed out');
  assert.equal(first.abort.signal.aborted, false); assert.equal(second.abort.signal.aborted, false);
  w.pass(1); w.pass(2);
  await Promise.all([first.done, second.done]);
  assert.equal(w.jobs('checks', 'done'), 2, 'both finished');
  assert.deepEqual(all<{ result: string }>(w.s.db, "SELECT result FROM jobs WHERE kind='checks' AND state='done'").map((j) => JSON.parse(j.result).outcome), ['passed', 'passed']);

  assert.ok(await runner.claimOne(), 'one new test run is taken');
  assert.equal(await runner.claimOne(), null, 'and only one');
  assert.equal(w.jobs('checks', 'leased'), 1); assert.equal(w.jobs('checks', 'queued'), 1);
});

test('a saved number of engineers reaches a running computer, and a lower one stops nothing', { timeout: 60_000 }, async (t) => {
  const provider = held();
  const w = await world(t, provider.adapter);
  await w.save(1, 0);
  const runner = w.start();
  assert.equal(runner.config.engineerSlots, 1);
  const first = await runner.claimOne(); assert.ok(first);
  assert.equal(await runner.claimOne(), null, 'one build at once');

  await w.save(2, 0);
  await runner.beat();
  const second = await runner.claimOne(); assert.ok(second, 'the heartbeat brought the new number');
  await until(() => provider.runs.length === 2, 'the two builds did not run at the same time');
  assert.equal(w.jobs('build', 'leased'), 2);

  await w.save(1, 0);
  await runner.beat();
  assert.equal(await runner.claimOne(), null);
  assert.ok(provider.runs.every((r) => !r.signal.aborted), 'work in hand goes on');
  for (const r of provider.runs) r.finish();
  await Promise.all([first.done, second.done]);
  assert.equal(w.jobs('build', 'done'), 2, 'both finished');
  assert.equal(w.jobs('checks', 'queued'), 2, 'both handed in a change to test');

  assert.ok(await runner.claimOne(), 'one new build is taken');
  assert.equal(await runner.claimOne(), null, 'and only one');
  assert.equal(w.jobs('build', 'leased'), 1);
});

test('a computer learns the saved numbers when it says hello, before it takes any work', { timeout: 60_000 }, async (t) => {
  const provider = held();
  const w = await world(t, provider.adapter);
  await w.save(2, 0);
  const runner = w.start();
  assert.ok(await runner.claimOne());
  assert.ok(await runner.claimOne(), 'two builds, though it was started with one');
  assert.deepEqual(w.claims[0], { free_engineer_slots: 2, free_test_slots: 0 });
});

test('a computer saved with no engineers and no test runs still asks, so that each task says why it waits', { timeout: 60_000 }, async (t) => {
  const w = await world(t);
  await w.save(0, 0);
  const runner = w.start();
  assert.equal(await runner.claimOne(), null);
  assert.deepEqual(w.claims, [{ free_engineer_slots: 0, free_test_slots: 0 }]);
  const wait = one<{ phase: string; cause_plain: string }>(w.s.db, "SELECT phase, cause_plain FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  assert.ok(wait.phase.startsWith('waiting_'), 'the task says it waits');
  assert.ok(wait.cause_plain);
});

test('a heartbeat says the numbers from the first change on, also when the change is taken back', (t) => {
  const s = setup(); t.after(s.close);
  const id = joinMachine(s.db).machine_id;
  const save = (tests: number) => s.db.prepare('UPDATE machines SET test_slots=? WHERE id=?').run(tests, id);
  const greet = () => hello(s.db, id, { version: '1', os: 'linux', cores: 4, mem_mb: 1000, providers: [], in_flight: [] }, T0, 60_000).response;
  const beat = () => heartbeat(s.db, id, [], T0, 60_000).slots;

  assert.deepEqual(beat(), { engineer_slots: 1, test_slots: 1 }, 'with no hello heard since the server started, it says them');
  assert.equal(greet().test_slots, 1);
  assert.deepEqual(beat(), {}, 'nothing new to say');
  save(2);
  assert.deepEqual(beat(), { engineer_slots: 1, test_slots: 2 });
  assert.deepEqual(beat(), { engineer_slots: 1, test_slots: 2 }, 'said again, in case the last answer was lost');
  save(1);
  assert.deepEqual(beat(), { engineer_slots: 1, test_slots: 1 }, 'the change that was taken back is said too');
  assert.equal(greet().test_slots, 1);
  assert.deepEqual(beat(), {});
});

test('an older server that says no numbers leaves the computer with the ones it was started with', async (t) => {
  const root = tempDir('vibmngr-slots-old-');
  const claims: unknown[] = [];
  const runner = new Runner({
    server: 'http://server.test', home: join(root, 'runner'), tokenFile: join(root, 'token'), adapter: 'fake', engineerSlots: 3, testSlots: 2,
    pollMs: 10, heartbeatMs: 3_600_000, name: 'test', adapters: registryOf([fakeAdapter]), sandbox: { platform: 'darwin' },
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/runner/claim') claims.push(JSON.parse(String(init?.body)));
      if (path === '/api/runner/hello') return Response.json({ machine_id: 'm1', heartbeat_s: 15, lease_s: 60, resume: [], discard: [] });
      return Response.json(path === '/api/runner/claim' ? { job: null } : { commands: [] });
    },
  });
  t.after(async () => { await runner.stop(); rmSync(root, { recursive: true, force: true }); });
  await runner.claimOne();
  await runner.beat();
  await runner.claimOne();
  assert.deepEqual(claims, [{ free_engineer_slots: 3, free_test_slots: 2 }, { free_engineer_slots: 3, free_test_slots: 2 }]);
});
