// A project's layered checks (its check_config: static, affects, full), driven through a real runner over real HTTP with
// the fake provider and a temporary git repository with a bare remote: the layers that the stage asks for run on the
// machine, in order, and gate the merge. The payload alone is tested in test/engine-checks-layers.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { makeRemote, remoteMain, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';

const GOOD = { files: [{ path: 'built.txt', content: 'built by the fake provider\n' }], commit: 'Add built.txt' };
const script = (s: object) => `Make built.txt.\nFAKE-SCRIPT: ${JSON.stringify(s)}`;

// The task's own check, then one command for each layer. Every command has its own text so the stored runs say which ran.
const OWN = { cmd: 'test -f built.txt', expect: 'exit0' };
const STATIC = 'echo layer-static-ran';
const MATCHING = { paths: ['built.txt'], cmd: 'echo layer-affects-matching-ran', expect: 'exit0' };
// docs/** is not touched by the change. If this ran it would also fail, because there is no docs folder.
const OTHER = { paths: ['docs/**'], cmd: 'test -d docs', expect: 'exit0' };
const FULL = { cmd: 'echo layer-full-ran', expect: 'exit0' };

async function world(staticChecks: unknown[]) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-runner-home-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', adapters: registryOf([fakeAdapter]), name: 'Test laptop', pollMs: 20 };
  // The sandbox has its own tests (test/runner-sandbox-wiring.test.ts), and not every machine can start one.
  config.sandbox = { available: () => false, allowUnsandboxed: true };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  // Stage 'development' has tests 'own_and_affected' (shared/risk.ts), so selectChecks asks for static plus affects, and not the full layer.
  seedProject(s.db, machineId, { repoUrl: remote.remote, checks: [OWN], body: script(GOOD), projectStage: 'development' });
  s.db.prepare('UPDATE projects SET check_config=? WHERE id=?').run(JSON.stringify({ static: staticChecks, affects: [MATCHING, OTHER], full: [FULL] }), 'p1');
  const runner = new Runner(config);
  const close = async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  };
  return { s, remote, runner, close };
}

const task = (w: { s: ReturnType<typeof setup> }) => one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");

test('the static layer and the affects rule that matches the change run on the machine, the one that does not match is left out, and the task merges', async (t) => {
  const w = await world([STATIC]); t.after(w.close);
  w.runner.begin();
  for (let i = 0; i < 1500 && task(w).stage !== 'merged'; i++) await new Promise((r) => setTimeout(r, 20));
  await w.runner.stop();
  assert.equal(task(w).stage, 'merged', 'the task was merged within 30 seconds');
  assert.equal(remoteMain(w.remote.remote), task(w).merged_sha);

  // What the server stored about the checks job: one run for each command that ran, in layer order. (After a merge the
  // runner may already have started the project's whole-suite batch job; that is not this job's checks, so it is left out.)
  const job = one<any>(w.s.db, "SELECT * FROM jobs WHERE kind='checks'");
  assert.equal(job.state, 'done');
  const runs = all<any>(w.s.db, 'SELECT * FROM check_runs WHERE job_id=? ORDER BY rowid', job.id);
  assert.deepEqual(runs.map((r) => [r.layer, r.cmd, r.ok, r.exit]), [
    ['static', STATIC, 1, 0],
    ['own', OWN.cmd, 1, 0],
    ['affected', MATCHING.cmd, 1, 0],
  ]);
  const cmds = runs.map((r) => r.cmd);
  assert.ok(!cmds.includes(OTHER.cmd), 'the rule for docs/** did not match the change, so its command did not run');
  assert.ok(!cmds.includes(FULL.cmd), 'a development project does not ask for the full layer');
  const attemptId = one<any>(w.s.db, 'SELECT id FROM attempts').id;
  for (const r of runs) assert.equal(r.attempt_id, attemptId);

  // The job's log says the same: the commands that ran, and not the one that did not.
  const log = readFileSync(join(w.s.dir, 'logs', job.id, 'job.log'), 'utf8');
  assert.match(log, /layer-static-ran/); assert.match(log, /layer-affects-matching-ran/);
  assert.doesNotMatch(log, /test -d docs/); assert.doesNotMatch(log, /layer-full-ran/);

  const attempt = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(attempt.outcome, 'merged'); assert.deepEqual(JSON.parse(attempt.files_changed), ['built.txt']);
});

test('a static command that fails keeps the task from merging, and the attempt records the failure', async (t) => {
  const w = await world(['false']); t.after(w.close);
  assert.equal(await w.runner.runOnce(), true, 'the build'); assert.equal(await w.runner.runOnce(), true, 'the test run');
  const row = task(w);
  assert.notEqual(row.stage, 'merged'); assert.equal(row.stage, 'ready'); assert.equal(row.merged_sha, null); assert.equal(row.attempts_count, 1);
  assert.equal(remoteMain(w.remote.remote), w.remote.seed, 'nothing reached the main line');

  const a = one<any>(w.s.db, 'SELECT * FROM attempts');
  assert.equal(a.outcome, 'checks_failed'); assert.equal(a.counted, 1); assert.equal(a.fail_code, 'checks_failed');
  assert.equal(a.fail_tech, 'Attempt 1 failed: false (exit 1)');
  assert.ok(a.fail_plain); assert.doesNotMatch(a.fail_plain, /false|exit/);

  // The static layer ran first and stopped the run: no later layer was started.
  assert.deepEqual(all<any>(w.s.db, 'SELECT layer, cmd, ok, exit FROM check_runs').map((r) => ({ ...r })), [{ layer: 'static', cmd: 'false', ok: 0, exit: 1 }]);
  assert.deepEqual(all<any>(w.s.db, 'SELECT kind, state FROM jobs ORDER BY created_at, rowid').map((j) => [j.kind, j.state]), [['build', 'done'], ['checks', 'done']], 'no review or merge was started');
});
