// A runner that told the server it refuses builds looks again at each heartbeat, so that a repaired computer is noticed
// without a restart: it then says hello again before its next claim. The runner is a real one; whether its sandbox works
// is the test's to change, and a stand-in for bwrap runs what it is given.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { Runner } from '../runner/index.ts';
import type { HelloRequest } from '../shared/runner-api.ts';
import { makeRemote, tempDir } from './helpers/git.ts';
import { joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const scripted = { skip: process.platform === 'win32' && 'the stand-in is a script run as a program' };
const BODY = `FAKE-SCRIPT: ${JSON.stringify({ files: [{ path: 'built.txt', content: 'built\n' }], commit: 'Add built.txt' })}`;

/** A runner that has joined a server and not yet said hello. `works` says whether its sandbox can be started now. */
async function world(t: TestContext, o: { works: boolean; adapter?: ProviderAdapter }) {
  const s = setup();
  const remote = makeRemote();
  const root = tempDir('vibmngr-looks-again-');
  const bwrap = join(root, 'bwrap');
  writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n');
  chmodSync(bwrap, 0o755);
  const m = joinMachine(s.db);
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, m.token);
  const sandbox = { works: o.works, asked: 0 };
  const hellos: HelloRequest[] = [];
  const adapter = o.adapter ?? fakeAdapter;
  const runner = new Runner({
    server: 'http://server.test', home: join(root, 'runner'), tokenFile, adapter: adapter.kind, engineerSlots: 1, testSlots: 0,
    pollMs: 10, heartbeatMs: 3_600_000, name: 'test', adapters: registryOf([adapter]),
    sandbox: { platform: 'linux', available: () => { sandbox.asked++; return sandbox.works; }, bwrap, home: root },
    // From an address on the home network, where a machine's token may come over http.
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/runner/hello') hellos.push(JSON.parse(String(init?.body)) as HelloRequest);
      return s.app.request(path, { ...init, headers: { ...(init?.headers as Record<string, string>), 'x-forwarded-for': '192.168.1.5' } });
    },
  });
  t.after(async () => { await runner.stop(); remote.close(); s.close(); rmSync(root, { recursive: true, force: true }); });
  const states = () => hellos.map((h) => h.sandbox?.state);
  const seed = () => seedProject(s.db, m.machine_id, { repoUrl: remote.remote, body: BODY, checks: [{ cmd: 'test -f built.txt', expect: 'exit0' }] });
  const cause = () => one<{ cause_code: string | null }>(s.db, "SELECT cause_code FROM phases WHERE task_id='N-1' AND ended_at IS NULL").cause_code;
  return { db: s.db, runner, sandbox, hellos, states, seed, cause };
}

test('with nothing changed, a heartbeat of a refusing runner sends no second hello', async (t) => {
  const w = await world(t, { works: false });
  w.seed();
  assert.equal(await w.runner.claimOne(), null);
  const asked = w.sandbox.asked;
  await w.runner.beat();
  assert.ok(w.sandbox.asked > asked, 'it looked again');
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.states(), ['refuses']);
});

test('once the sandbox works, a heartbeat and a claim say hello again, and the waiting build is handed out', scripted, async (t) => {
  const w = await world(t, { works: false });
  w.seed();
  assert.equal(await w.runner.claimOne(), null);
  assert.equal(w.cause(), 'waiting_sandbox');

  w.sandbox.works = true;
  await w.runner.beat();
  const job = await w.runner.claimOne();
  assert.equal(job?.kind, 'build');
  await job.done;
  assert.deepEqual(w.states(), ['refuses', 'on']);
  assert.equal(JSON.parse(one<{ result: string }>(w.db, "SELECT result FROM jobs WHERE kind='build'").result).outcome, 'ok');

  await w.runner.beat();
  await (await w.runner.claimOne())?.done;
  assert.deepEqual(w.states(), ['refuses', 'on'], 'it says it once');
});

test('a runner that reported that its sandbox works does not look again at a heartbeat', async (t) => {
  const w = await world(t, { works: true });
  await w.runner.connect();
  const asked = w.sandbox.asked;
  w.sandbox.works = false;
  await w.runner.beat();
  assert.equal(w.sandbox.asked, asked);
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.states(), ['on']);
});

test('a job that runs while hello is said again goes on', scripted, async (t) => {
  let release!: () => void, began!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const running = new Promise<void>((done) => { began = done; });
  let stopped: boolean | undefined;
  const adapter: ProviderAdapter = {
    ...fakeAdapter,
    async run(r) {
      began();
      await held;
      stopped = r.signal.aborted;
      return fakeAdapter.run(r);
    },
  };
  const w = await world(t, { works: false, adapter });
  w.seed();
  // The product manager's shaping of a task is handed out by a refusing machine.
  w.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run();
  const job = (await w.runner.claimOne())!;
  assert.equal(job.kind, 'role');
  await running;
  const { id } = one<{ id: string }>(w.db, 'SELECT id FROM jobs');

  w.sandbox.works = true;
  await w.runner.beat();
  assert.equal(await w.runner.claimOne(), null);
  assert.deepEqual(w.states(), ['refuses', 'on']);
  assert.deepEqual(w.hellos[1]!.in_flight, [{ job_id: id }]);
  release();
  await job.done;
  assert.equal(stopped, false);
  assert.equal(one<{ state: string }>(w.db, 'SELECT state FROM jobs WHERE id=?', id).state, 'done');
});
