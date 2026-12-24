// A build that ends 'aborted' was cut off by a runner that was closing, as at every update of a computer: it says so, and
// never that the owner stopped it. The same for an install of packages that the closing cut off, which is no failure of
// the computer. A real server; the last cases also have a real runner and real git.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { finishWork } from '../server/engine/report.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun } from '../runner/adapters/types.ts';
import { words } from '../shared/words.ts';
import type { BuildPayload, JobResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';
import { all, clock, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60 * 1000;
const CUT = words('build_cut_off', { n: 1 });
const ABORTED: JobResult = { outcome: 'aborted', files_changed: [] };

type Server = ReturnType<typeof setup>;
const attempts = (s: Server) => all<{ outcome: string | null; counted: number; fail_code: string | null; fail_tech: string | null; fail_plain: string | null }>(
  s.db, "SELECT outcome, counted, fail_code, fail_tech, fail_plain FROM attempts WHERE task_id='N-1' ORDER BY n");
const story = (s: Server) => all<{ text_code: string; text_tech: string; text_plain: string }>(s.db, "SELECT text_code, text_tech, text_plain FROM events WHERE task_id='N-1' ORDER BY at, rowid");
const task = (s: Server) => one<{ stage: string; attempts_count: number }>(s.db, "SELECT stage, attempts_count FROM tasks WHERE id='N-1'");
const questions = (s: Server) => all<{ body_code: string }>(s.db, 'SELECT body_code FROM questions');

/** Attempt `n` ended as cut off: stored in both wordings on the attempt and in the story, not counted, and the task goes on. */
function assertCutOff(s: Server, n = 1) {
  const w = words('build_cut_off', { n });
  assert.deepEqual({ ...attempts(s)[n - 1] }, { outcome: 'stopped', counted: 0, fail_code: 'build_cut_off', fail_tech: w.tech, fail_plain: w.plain });
  const line = story(s).filter((e) => e.text_code === 'build_cut_off')[n - 1];
  assert.deepEqual([line?.text_tech, line?.text_plain], [w.tech, w.plain]);
  assert.deepEqual({ ...task(s) }, { stage: 'ready', attempts_count: 0 });
  assert.doesNotMatch(`${attempts(s)[n - 1].fail_plain} ${line.text_plain}`, /by you/);
}

test('the words say who did it, in both wordings', () => {
  assert.equal(CUT.tech, 'Attempt 1 cut off: the runner was closing: attempt not counted');
  assert.equal(CUT.plain, 'Attempt 1 was cut off, because the computer that worked on it was shutting down or being updated. It does not count against the task, which goes on when the computer is ready again.');
});

/** The real app with its engine on a fixed clock, one machine, and task N-1 being built. */
function building() {
  const s = setup(); const c = clock(); const ctx = s.app.engine;
  ctx.now = () => c.now;
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  assert.equal(job.payload.kind, 'build');
  return { s, finish: (result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result }) };
}

test('a build that ends aborted is stored as cut off, not counted, and the task is ready', (t) => {
  const w = building(); t.after(w.s.close);
  w.finish(ABORTED);
  assertCutOff(w.s);
  assert.deepEqual(questions(w.s), []);
});

test("the owner's Stop during a build keeps its words, and the late aborted result changes nothing", async (t) => {
  const w = building(); t.after(w.s.close);
  await w.s.login();
  assert.equal((await w.s.call('POST', '/api/tasks/N-1/stop')).status, 200);
  const stopped = words('stopped', { n: 1, by: 'the owner' });
  assert.equal(stopped.plain, 'Attempt 1 was stopped by you. It does not count against the task.');
  assert.deepEqual({ ...attempts(w.s)[0] }, { outcome: 'stopped', counted: 0, fail_code: 'stopped', fail_tech: stopped.tech, fail_plain: stopped.plain });
  const before = [attempts(w.s), story(w.s), task(w.s)];
  assert.equal(w.finish(ABORTED).ignored, true);
  assert.deepEqual([attempts(w.s), story(w.s), task(w.s)], before);
});

/** What the next engineer run does: nothing but wait to be stopped, or end in an error. */
type Step = (r: RoleRun) => Promise<'aborted' | 'error'>;
const untilStopped = (r: RoleRun) => new Promise<void>((done) => { if (r.signal.aborted) done(); else r.signal.addEventListener('abort', () => done(), { once: true }); });

/** Looks again and again until `ready` holds, and fails after the deadline. */
async function until(ready: () => boolean, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!ready()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A real server over HTTP and runners that join it. With `install`, the project has a package file and an install command. */
async function world(t: { after(fn: () => unknown): void }, o: { install?: boolean } = {}) {
  const s = setup();
  const remote = makeRemote();
  const home = tempDir('vibmngr-cut-off-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const steps: Step[] = [];
  /** What each engineer run found in the file the first one may leave. */
  const found: (string | null)[] = [];
  const adapter = {
    ...fakeAdapter,
    async run(r: RoleRun): Promise<RoleResult> {
      const file = join(r.cwd, 'half.txt');
      found.push(existsSync(file) ? readFileSync(file, 'utf8') : null);
      const step = steps.shift();
      assert.ok(step, 'an engineer run that the test did not expect');
      return { state: await step(r), text: '', usage: { tokensIn: 0, tokensOut: 0, costEstimated: false }, limitsSeen: [], durationMs: 1 };
    },
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: fakeAdapter.kind, name: 'Test laptop', pollMs: 20,
    adapters: registryOf([adapter]), sandbox: { available: () => false, allowUnsandboxed: true },
  };
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, maxAttempts: 20 });

  /** The install command notes that it began, then fails when the file `broken` is there, and else sleeps. */
  const began = join(home, 'install-began'), broken = join(home, 'install-broken');
  if (o.install) {
    pushCommit(remote.remote, { '.gitignore': 'node_modules/\n', 'package.json': '{}\n' }, 'A package file');
    const cmd = `echo began >> '${began}'; if test -f '${broken}'; then exit 1; fi; sleep 60`;
    s.db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ install: cmd }));
  }
  const installs = () => (existsSync(began) ? readFileSync(began, 'utf8').trim().split('\n').length : 0);

  const runners: Runner[] = [];
  const newRunner = () => { const r = new Runner(config); runners.push(r); return r; };
  t.after(async () => {
    for (const r of runners) await r.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });

  /** Lets every wait that is over in real life be over now (the rest after a failure of the computer). */
  const rest = () => { s.db.exec(`UPDATE attempts SET ended_at = ended_at - ${DAY}; UPDATE jobs SET ended_at = ended_at - ${DAY}`); };
  /** A new runner takes the build and is closed once `reached` holds. */
  const closeDuring = async (reached: () => boolean, what: string) => {
    rest();
    const runner = newRunner();
    const job = await runner.claimOne();
    assert.ok(job, 'there was a job');
    await until(reached, what);
    await runner.stop();
    await job.done;
  };
  const closeDuringInstall = async () => { const before = installs(); await closeDuring(() => installs() > before, 'the install to begin'); };
  /** A build whose install fails by itself. */
  const failInstall = async () => {
    rest(); writeFileSync(broken, '');
    assert.equal(await newRunner().runOnce(), true, 'there was a job');
    rmSync(broken);
  };
  const payload = () => JSON.parse(one<{ payload: string }>(s.db, "SELECT payload FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").payload) as BuildPayload;
  const result = () => JSON.parse(one<{ result: string }>(s.db, "SELECT result FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").result) as { outcome: string };

  return { s, steps, found, rest, newRunner, closeDuring, closeDuringInstall, failInstall, installs, payload, result };
}

/** An engineer that leaves half a file behind and works until it is stopped. */
function halfDone(w: Awaited<ReturnType<typeof world>>) {
  let working = false;
  w.steps.push(async (r) => {
    writeFileSync(join(r.cwd, 'half.txt'), 'not committed\n');
    working = true;
    await untilStopped(r);
    return 'aborted';
  });
  return () => working;
}

test('a runner closed while the engineer works: cut off, both screens say so, and the next build goes on from the work', async (t) => {
  const w = await world(t);
  await w.closeDuring(halfDone(w), 'the engineer to work');
  assert.equal(w.result().outcome, 'aborted');
  assertCutOff(w.s);

  await w.s.login();
  const detail = await w.s.call('GET', '/api/tasks/N-1');
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json.attempts, [{ n: 1, text: { tech: CUT.tech, plain: CUT.plain } }]);
  assert.equal(detail.json.problem.plain, CUT.plain);
  const now = await w.s.call('GET', '/api/now?since=0');
  assert.equal(now.status, 200);
  assert.equal(now.json.cards.find((c: { id: string }) => c.id === 'N-1').problem.plain, CUT.plain);

  w.rest();
  w.steps.push(async () => 'error');
  assert.equal(await w.newRunner().runOnce(), true, 'there was a job');
  assert.equal(w.payload().resume, true);
  assert.deepEqual(w.found, [null, 'not committed\n'], 'the next engineer finds what the first one left');
});

test('a runner closed while the packages are installed: cut off, and three in a row ask the owner nothing', async (t) => {
  const w = await world(t, { install: true });
  for (const n of [1, 2, 3]) {
    await w.closeDuringInstall();
    assert.equal(w.result().outcome, 'aborted');
    assertCutOff(w.s, n);
  }
  assert.deepEqual(questions(w.s), []);
  assert.deepEqual(w.found, [], 'no engineer ran');
});

test('an install that fails by itself is still a failure of the computer, and a closing between changes nothing about the count', async (t) => {
  const w = await world(t, { install: true });
  await w.failInstall();
  assert.equal(w.result().outcome, 'env_failed');
  await w.failInstall();
  await w.closeDuringInstall();
  assert.deepEqual(questions(w.s), []);
  assert.equal(task(w.s).stage, 'ready');

  await w.failInstall();
  assert.deepEqual(attempts(w.s).map((a) => a.fail_code), ['env_failed', 'env_failed', 'build_cut_off', 'env_failed']);
  assert.equal(task(w.s).stage, 'held');
  assert.deepEqual(questions(w.s).map((q) => q.body_code), ['question_env_cap']);
});
