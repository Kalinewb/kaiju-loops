// An attempt that was to go on from kept work, and failed before its engineer started (its install, the repository out of
// reach, no safe place to run), loses nothing: the next attempt goes on from the same work, and such a failure does not
// count towards the limit of attempts in a row. A real server, a real runner and real git; only what the engineer does in
// its files is written by the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { RoleResult, RoleRun, RunState } from '../runner/adapters/types.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { all, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const CUT_SENTENCES = /An earlier try at this task was cut off, and its unfinished work is in your files.*It was never tested, so check it/s;
const DAY = 24 * 60 * 60 * 1000;

/** What one build run does in its files, and how it ends. */
type Step = (dir: string) => RunState;
/** What the run found when it started. */
interface Seen { prompt: string; head: string; status: string; files: Record<string, string | null> }
const WATCHED = ['committed.txt', 'README.md', 'fresh/new.txt', 'old.txt', 'one.txt', 'two.txt', 'three.txt'];

const put = (dir: string, path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };

/** Committed, changed, new and deleted files, then a usage limit. */
const halfDone: Step = (dir) => {
  put(dir, 'committed.txt', 'committed by the first try\n'); sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'First part');
  appendFileSync(join(dir, 'README.md'), 'changed but not committed\n');
  put(dir, 'fresh/new.txt', 'new and not committed\n');
  rmSync(join(dir, 'old.txt'));
  return 'limit';
};
const writes = (path: string, end: RunState): Step => (dir) => { put(dir, path, `${path}\n`); return end; };

async function world(t: { after(fn: () => unknown): void }) {
  const s = setup();
  const remote = makeRemote();
  // A package file, so that a failing install is not tolerated.
  pushCommit(remote.remote, { 'package.json': '{"name":"files"}\n', 'old.txt': 'old\n' }, 'Files to work on');
  const home = tempDir('vibmngr-resume-env-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const steps: Step[] = [];
  const seen: Seen[] = [];
  const adapter = {
    ...fakeAdapter,
    async run(r: RoleRun): Promise<RoleResult> {
      seen.push({
        prompt: r.prompt, head: sh(r.cwd, 'rev-parse', 'HEAD'), status: sh(r.cwd, 'status', '--porcelain'),
        files: Object.fromEntries(WATCHED.map((p) => [p, existsSync(join(r.cwd, p)) ? readFileSync(join(r.cwd, p), 'utf8') : null])),
      });
      const step = steps.shift();
      assert.ok(step, 'a build run that the test did not expect');
      const state = step(r.cwd);
      return {
        text: '', usage: { tokensIn: 1, tokensOut: 1, costEstimated: false }, limitsSeen: [], durationMs: 1, state, structured: { summary: 'Done.' },
        ...(state === 'limit' ? { limit: { window: 'five_hour' as const, tech: 'test limit' } } : {}),
      };
    },
  };

  const config: RunnerConfig = { ...configFromArgs([], { VIBMNGR_SERVER: url }).config, home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test laptop', pollMs: 20, adapters: registryOf([adapter]) };
  const sandbox = { available: () => false, allowUnsandboxed: true };
  config.sandbox = sandbox;
  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  seedProject(s.db, machineId, { repoUrl: remote.remote, checks: [{ cmd: 'true', expect: 'exit0' }], maxAttempts: 20 });
  const runner = new Runner(config);
  t.after(async () => {
    await runner.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    remote.close(); rmSync(home, { recursive: true, force: true }); s.close();
  });
  const repo = join(home, 'repos', 'N'), away = `${remote.remote}.away`, broken = join(home, 'install-fails');

  const w = {
    s, remote, repo, sandbox, steps, seen,
    /** Lets every wait that is over in real life be over now (a usage limit, the rest after a failure of the machine). */
    rest: () => { s.db.exec(`UPDATE attempts SET ended_at = ended_at - ${DAY}; UPDATE jobs SET ended_at = ended_at - ${DAY}`); },
    async job() { w.rest(); assert.equal(await runner.runOnce(), true, 'there was a job'); },
    /** The next build, which must be the one `step` describes. */
    async build(step: Step) { steps.push(step); await w.job(); assert.equal(steps.length, 0, 'an engineer ran'); },
    /** The next build, which fails on this computer before an engineer starts. */
    async failedBuild() {
      const runs = seen.length;
      await w.job();
      assert.equal(seen.length, runs, 'no engineer started');
      assert.equal(w.attempts().at(-1), 'env_failed');
    },
    /** Every install fails from here on, until the returned function is called. */
    breakInstall() {
      s.db.prepare('UPDATE projects SET check_config=?').run(JSON.stringify({ install: `test ! -f '${broken}'` }));
      writeFileSync(broken, '');
      return () => rmSync(broken);
    },
    /** The repository cannot be reached from here on, until the returned function is called. */
    cutRepository() {
      renameSync(remote.remote, away);
      return () => renameSync(away, remote.remote);
    },
    payload: () => JSON.parse(one<{ payload: string }>(s.db, "SELECT payload FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1").payload) as BuildPayload,
    attempts: () => all<{ outcome: string | null }>(s.db, "SELECT outcome FROM attempts WHERE task_id='N-1' ORDER BY n").map((a) => a.outcome),
    log: () => { const j = one<{ id: string }>(s.db, "SELECT id FROM jobs WHERE kind='build' ORDER BY rowid DESC LIMIT 1"); return readFileSync(join(s.dir, 'logs', j.id, 'job.log'), 'utf8'); },
  };
  return w;
}

type World = Awaited<ReturnType<typeof world>>;

/** The last build was asked to go on, and its run found all that halfDone left, on the main line and not committed. */
function assertWentOn(w: World) {
  assert.equal(w.payload().resume, true);
  const run = w.seen.at(-1)!;
  assert.equal(run.files['committed.txt'], 'committed by the first try\n');
  assert.match(run.files['README.md']!, /changed but not committed/);
  assert.equal(run.files['fresh/new.txt'], 'new and not committed\n');
  assert.equal(run.files['old.txt'], null, 'the deleted file stays deleted');
  assert.equal(run.head, sh(w.remote.remote, 'rev-parse', 'main'), 'the work lies on the main line, not committed');
  assert.deepEqual(run.status.split('\n').map((l) => l.slice(3)).sort(), ['README.md', 'committed.txt', 'fresh/new.txt', 'old.txt']);
  assert.match(run.prompt, CUT_SENTENCES);
}

/** The last build was not asked to go on, and its run found the files of the main line. */
function assertStartedClean(w: World) {
  assert.equal(w.payload().resume, undefined);
  const run = w.seen.at(-1)!;
  assert.equal(run.status, '');
  assert.equal(run.head, sh(w.remote.remote, 'rev-parse', 'main'));
  for (const path of ['committed.txt', 'fresh/new.txt', 'one.txt', 'two.txt', 'three.txt']) assert.equal(run.files[path], null, path);
  assert.doesNotMatch(run.prompt, CUT_SENTENCES);
}

for (const { name, breaks, times } of [
  { name: 'an install that failed', breaks: 'breakInstall', times: 1 },
  { name: 'a repository that could not be reached', breaks: 'cutRepository', times: 1 },
  { name: 'two attempts that could not reach the repository', breaks: 'cutRepository', times: 2 },
  { name: 'two failed installs', breaks: 'breakInstall', times: 2 },
] as const) {
  test(`after ${name}, the next attempt goes on from the work of the one that was cut off`, async (t) => {
    const w = await world(t);
    w.breakInstall()(); // an install that works until it is broken again
    await w.build(halfDone);
    const mend = w[breaks]();
    for (let i = 0; i < times; i++) {
      await w.failedBuild();
      assert.equal(w.payload().resume, true, 'each of them was asked to go on');
    }
    mend();
    await w.build(() => 'error');
    assertWentOn(w);
  });
}

test('when the engineer could not be started after the kept work was written, the next attempt still goes on from it', async (t) => {
  const w = await world(t);
  await w.build(halfDone);
  w.sandbox.allowUnsandboxed = false;
  await w.failedBuild();
  assert.match(w.log(), /going on from the unfinished work of the last attempt/, 'it failed after the work was in its files');
  w.sandbox.allowUnsandboxed = true;
  await w.build(() => 'error');
  assertWentOn(w);
});

test('with no copy of the repository on the computer yet there is nothing to pass on, and the log says nothing of it', async (t) => {
  const w = await world(t);
  await w.build(halfDone);
  rmSync(w.repo, { recursive: true, force: true });
  const mend = w.cutRepository();
  await w.failedBuild();
  assert.equal(w.payload().resume, true);
  assert.doesNotMatch(w.log(), /unfinished work/);
  mend();
});

test('after an engineer that went on and ended in a failure of the computer, the next attempt starts clean', async (t) => {
  const w = await world(t);
  await w.build(halfDone);
  await w.build(() => 'env_failed');
  assertWentOn(w);
  assert.deepEqual(w.attempts(), ['limit', 'env_failed']);
  await w.build(() => 'error');
  assertStartedClean(w);
});

test('a first attempt whose install fails is followed by one that is not asked to go on', async (t) => {
  const w = await world(t);
  const mend = w.breakInstall();
  await w.failedBuild();
  mend();
  await w.build(() => 'error');
  assertStartedClean(w);
});

test('a failed install between them does not count: after two attempts that went on, the next starts clean', async (t) => {
  const w = await world(t);
  w.breakInstall()();
  await w.build(writes('one.txt', 'limit'));
  await w.build(writes('two.txt', 'limit'));
  assert.equal(w.payload().resume, true);
  const mend = w.breakInstall();
  await w.failedBuild();
  mend();
  await w.build(writes('three.txt', 'limit'));
  assert.equal(w.payload().resume, true, 'the second attempt that builds on the kept work');
  assert.equal(w.seen.at(-1)!.files['one.txt'], 'one.txt\n');
  assert.equal(w.seen.at(-1)!.files['two.txt'], 'two.txt\n');
  await w.build(() => 'error');
  assertStartedClean(w);
});

test("after a failed install and then the owner's Stop, the next attempt starts clean", async (t) => {
  const w = await world(t);
  w.breakInstall()();
  await w.build(halfDone);
  const mend = w.breakInstall();
  await w.failedBuild();
  mend();
  w.rest();
  await w.s.login();
  for (const action of ['stop', 'start']) {
    const res = await w.s.call('POST', `/api/tasks/N-1/${action}`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
  }
  await w.build(() => 'error');
  assertStartedClean(w);
});
