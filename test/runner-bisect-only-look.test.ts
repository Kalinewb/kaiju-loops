// A bisect job that only looks for an earlier revert: it says whether the revert is on the main line, runs none of the
// project's commands and pushes nothing. Real temporary repositories with a bare remote; the revert it finds is one the
// bisect itself pushed.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { runBisectJob } from '../runner/bisect-job.ts';
import { RunnerHome } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BisectJobResult, BisectPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

/** A green commit, then L-1, then L-2 which breaks the suite (the file `v` must read "ok"). */
function broken(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const out = tempDir('vibmngr-look-test-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });
  const ctl = new AbortController();
  const env: JobEnv = { home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: ctl.signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'base');
  const one = pushCommit(remote.remote, { a: 'one\n' }, 'L-1 work');
  const red = pushCommit(remote.remote, { v: 'broken\n' }, 'L-2 work');
  const bisect: BisectPayload = {
    kind: 'bisect', project, green, red, merged: [{ task_id: 'L-1', from: green, sha: one }, { task_id: 'L-2', from: one, sha: red }],
    checks: [{ cmd: 'grep -qx ok v', expect: 'exit0' }], timeout_s: 30,
  };
  /** What a project command would leave behind if one were run. */
  const marker = join(out, 'ran');
  const writes = `: > '${marker}'`;
  const look = (over: Partial<BisectPayload> = {}) => runBisectJob(env, {
    kind: 'bisect', project, green: null, red, merged: [], only_look: 'L-2',
    checks: [{ cmd: writes, expect: 'exit0' }], install: { command: writes }, timeout_s: 30, ...over,
  } as BisectPayload);
  return { remote: remote.remote, root: remote.root, project, red, ctl, bisect: () => runBisectJob(env, bisect), look, marker };
}

/** The steps of a look, which must be accepted by the server, with the main line as it was and no project command run. */
async function looked(w: ReturnType<typeof broken>, over: Partial<BisectPayload> = {}, remote = w.remote) {
  const before = remoteMain(remote);
  const r = await w.look(over);
  assert.equal(remoteMain(remote), before, 'the main line is as it was');
  assert.equal(existsSync(w.marker), false, 'no project command ran');
  assert.equal(parseResult('bisect', r).ok, true);
  assert.equal(r.outcome, 'done');
  const done = r as Extract<BisectJobResult, { outcome: 'done' }>;
  assert.equal(done.failed, undefined);
  return { codes: done.outcomes.map((o) => o.code), revert: done.revert_sha, culprit: done.culprit };
}

test('the revert is on the main line, under later work: reverted, with its commit', async (t) => {
  const w = broken(t);
  const first = await w.bisect();
  assert.equal(first.outcome, 'done');
  const revert = (first as Extract<BisectJobResult, { outcome: 'done' }>).revert_sha!;
  assert.deepEqual(await looked(w), { codes: ['culprit_found', 'reverted'], revert, culprit: 'L-2' });
  pushCommit(w.remote, { v: 'changed since\n' }, 'later work on the same lines');
  assert.deepEqual(await looked(w), { codes: ['culprit_found', 'reverted'], revert, culprit: 'L-2' });
});

test('there is no revert on the main line: the change is still there', async (t) => {
  const w = broken(t);
  pushCommit(w.remote, { b: 'later\n' }, 'Revert L-1: it broke the tests on main\n\nTask: L-1');
  assert.deepEqual(await looked(w), { codes: ['culprit_found', 'push_failed'], revert: null, culprit: 'L-2' });
});

test('a revert that was itself reverted does not count', async (t) => {
  const w = broken(t);
  const first = await w.bisect() as Extract<BisectJobResult, { outcome: 'done' }>;
  const clone = tempDir('vibmngr-revert-');
  try {
    sh(clone, 'clone', '-q', w.remote, '.');
    sh(clone, 'revert', '--no-edit', first.revert_sha!);
    sh(clone, 'push', '-q', 'origin', 'HEAD:main');
  } finally { rmSync(clone, { recursive: true, force: true }); }
  assert.deepEqual(await looked(w), { codes: ['culprit_found', 'push_failed'], revert: null, culprit: 'L-2' });
});

test('the repository cannot be reached, with a clone already there: not known', async (t) => {
  const w = broken(t);
  await w.bisect();
  renameSync(w.remote, `${w.remote}.away`);
  assert.deepEqual(await looked(w, {}, `${w.remote}.away`), { codes: ['culprit_found', 'revert_unknown'], revert: null, culprit: 'L-2' });
});

test('the clone cannot be made: not known', async (t) => {
  const w = broken(t);
  const nowhere = { ...w.project, repo_url: join(w.root, 'nowhere.git') };
  assert.deepEqual(await looked(w, { project: nowhere }), { codes: ['culprit_found', 'revert_unknown'], revert: null, culprit: 'L-2' });
});

test('the main line no longer contains the red commit', async (t) => {
  const w = broken(t);
  sh(w.remote, 'update-ref', 'refs/heads/main', `${w.red}^`);
  assert.deepEqual(await looked(w), { codes: ['main_rewritten'], revert: null, culprit: 'L-2' });
});

test('a job stopped before the look is not run', async (t) => {
  const w = broken(t);
  const before = remoteMain(w.remote);
  w.ctl.abort();
  assert.equal((await w.look()).outcome, 'not_run');
  assert.equal(remoteMain(w.remote), before);
  assert.equal(existsSync(w.marker), false);
});

test('a red commit that is not a commit id is not run', async (t) => {
  const w = broken(t);
  assert.equal((await w.look({ red: '--upload-pack=x' })).outcome, 'not_run');
});
