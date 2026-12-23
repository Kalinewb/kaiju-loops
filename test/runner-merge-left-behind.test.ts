// What a build, a test or a stopped runner leaves behind does not make a merge fail and throw the finished change away:
// an untracked read-only folder, and the locks of a git command that was killed after the engineer's run.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { GitError, RunnerHome, cleanWorktree, createWorktree, openFolders } from '../runner/git.ts';
import { runBuild, runChecksJob, runMerge } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { checkSandbox } from '../runner/run-sandbox.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { BuildPayload, CheckSpec, ChecksPayload, MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh } from './helpers/git.ts';

const role = { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' } as const;
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };

const noLinks = process.platform === 'win32' && 'links need rights there';
const noReadOnly = process.platform === 'win32' ? 'folders cannot be made read-only there'
  : process.getuid?.() === 0 && 'root can remove from a read-only folder, so nothing would be tested';

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
}
function commit(dir: string, files: Record<string, string>): string {
  write(dir, files);
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'The attempt');
  return sh(dir, 'rev-parse', 'HEAD');
}
/** A folder holding a file, read-only. */
function lockedFolder(dir: string): void {
  write(dir, { 'deeper/file': 'x\n' });
  chmodSync(join(dir, 'deeper'), 0o555);
  chmodSync(dir, 0o555);
}
const gitFolder = (dir: string) => sh(dir, 'rev-parse', '--absolute-git-dir');
const cloneFolder = (dir: string) => sh(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
const branchLock = (dir: string, branch: string) => join(cloneFolder(dir), 'refs', 'heads', `${branch}.lock`);
const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const onMain = (w: World) => sh(w.remote.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n');
const newerWork = (w: World) => pushCommit(w.remote.remote, { 'src/newer.txt': 'newer\n' }, 'Newer work');

const PASSES = 'test -f src/mine.txt';

/** A project without an install command, a runner for it, and one task whose test command is `cmd`. */
function world(t: TestContext, cmd: string = PASSES) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-left-merge-')));
  const remote = makeRemote();
  t.after(() => { remote.close(); openFolders(base); rmSync(base, { recursive: true, force: true }); });
  const main = pushCommit(remote.remote, { 'src/first.txt': 'first\n' }, 'The project');
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const lines: string[] = [];
  const env = (more: Partial<JobEnv> = {}): JobEnv => ({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { lines.push(s); },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, ...more,
  });
  const check: CheckSpec = { cmd, expect: 'exit0' };
  const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [check], files: [], allow_test_edits: false };
  const build: BuildPayload = { kind: 'build', project, attempt, task, role, last_failure: null, max_seconds: 30, max_usd: null };
  const checks = (head: string): ChecksPayload => ({
    kind: 'checks', project, attempt, task, base_sha: main, head_sha: head, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  const merge = (head: string): MergePayload => ({ kind: 'merge', project, attempt, task, head_sha: head, project_stage: 'development' });
  /** An engineer that commits its change and then does `leave` in its folder. */
  const engineer = (leave: (dir: string) => void): JobEnv => {
    const adapter: ProviderAdapter = { ...fakeAdapter, run: async (run) => { commit(run.cwd, { 'src/mine.txt': 'mine\n' }); leave(run.cwd); return fakeAdapter.run({ ...run, prompt: 'FAKE-SCRIPT: {"commit": false}' }); } };
    return env({ adapters: registryOf([adapter]), defaultAdapter: 'fake' });
  };
  return { base, remote, home, project, lines, env, engineer, build, checks, merge };
}
type World = ReturnType<typeof world>;

/** Builds with an engineer that does `leave`, runs the tests, and returns the built commit and its worktree. */
async function tested(w: World, leave: (dir: string) => void = () => {}) {
  const result = await runBuild(w.engineer(leave), w.build);
  assert.equal(result.outcome, 'ok', w.lines.join(''));
  const head = result.head_sha!;
  assert.deepEqual(await runChecksJob(w.env(), w.checks(head)), { outcome: 'passed' }, w.lines.join(''));
  return { head, dir: w.home.worktreeDir(w.project, 'N-1', 1) };
}

/** Merges as the runner does, after newer work reached the main line when `moved`, and checks what is on it then. */
async function merges(w: World, head: string, moved: boolean) {
  const newer = moved ? newerWork(w) : null;
  const merged = await runMerge(w.env(), w.merge(head));
  assert.equal(merged.outcome, 'merged', `${merged.detail}\n${w.lines.join('')}`);
  assert.equal(merged.sha, remoteMain(w.remote.remote));
  if (newer) assert.equal(sh(w.remote.remote, 'rev-parse', 'main^'), newer);
  else assert.equal(merged.sha, head);
  assert.equal(sh(w.remote.remote, 'show', 'main:src/mine.txt'), 'mine');
}

const when = (moved: boolean) => (moved ? ' after a rebase' : '');

for (const moved of [false, true]) {
  test(`a read-only folder left by the engineer: the change is merged${when(moved)}, without the folder`, { skip: noReadOnly }, async (t) => {
    const w = world(t);
    const { head, dir } = await tested(w);
    // Made after the tests job, which removes what the engineer left uncommitted: the merge has to cope with it too.
    lockedFolder(join(dir, 'stray'));
    assert.ok(there(join(dir, 'stray/deeper/file')), 'the folder is still there when the merge starts');
    await merges(w, head, moved);
    assert.deepEqual(onMain(w).filter((f) => f.startsWith('stray')), []);
  });

  test(`a read-only folder left by the task's test command: the change is merged${when(moved)}, without the folder`, { skip: noReadOnly }, async (t) => {
    const w = world(t, `${PASSES} && mkdir -p stray/deeper && echo x > stray/deeper/file && chmod 555 stray/deeper stray`);
    const { head, dir } = await tested(w);
    assert.ok(there(join(dir, 'stray/deeper/file')), 'the folder is still there when the merge starts');
    await merges(w, head, moved);
    assert.deepEqual(onMain(w).filter((f) => f.startsWith('stray')), []);
  });
}

const locks: { name: string; skip: string | false; leave: (lock: string, outside: string) => void }[] = [
  { name: 'a file', skip: false, leave: (lock) => writeFileSync(lock, '') },
  { name: 'a link to a file outside', skip: noLinks, leave: (lock, outside) => symlinkSync(outside, lock) },
  { name: 'a folder', skip: false, leave: (lock) => write(lock, { 'inside/file': 'x\n' }) },
];

for (const { name, skip, leave } of locks) {
  for (const moved of [false, true]) {
    test(`index.lock left as ${name} after the tests passed: the change is merged${when(moved)}`, { skip }, async (t) => {
      const w = world(t);
      const outside = join(w.base, 'outside');
      writeFileSync(outside, 'keep\n');
      const { head, dir } = await tested(w);
      leave(join(gitFolder(dir), 'index.lock'), outside);
      await merges(w, head, moved);
      assert.equal(readFileSync(outside, 'utf8'), 'keep\n');
    });
  }
}

test('HEAD.lock and the lock of the attempt\'s branch left after the tests passed: the change is merged after a rebase', async (t) => {
  const w = world(t);
  const { head, dir } = await tested(w);
  writeFileSync(join(gitFolder(dir), 'HEAD.lock'), '');
  writeFileSync(branchLock(dir, attempt.branch), '');
  await merges(w, head, true);
});

test('a merge stopped in the middle of its rebase, with index.lock left, is finished when it is run again', async (t) => {
  const w = world(t);
  const { head, dir } = await tested(w);
  const merge = () => mergeAttempt(w.home, w.merge(head), (s) => { w.lines.push(s); }, checkSandbox(w.env()));

  const hook = join(w.remote.remote, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal((await merge()).outcome, 'error');
  rmSync(hook);

  const newer = newerWork(w);
  sh(dir, 'fetch', '-q', 'origin', 'main');
  assert.throws(() => sh(dir, 'rebase', '--exec', 'false', 'FETCH_HEAD'));
  assert.ok(existsSync(join(gitFolder(dir), 'rebase-merge')), 'a rebase is left in progress');
  writeFileSync(join(gitFolder(dir), 'index.lock'), '');

  const merged = await merge();
  assert.equal(merged.outcome, 'merged', `${merged.detail}\n${w.lines.join('')}`);
  assert.equal(merged.sha, remoteMain(w.remote.remote));
  assert.equal(sh(w.remote.remote, 'rev-parse', 'main^'), newer);
  assert.equal(sh(w.remote.remote, 'show', 'main:src/mine.txt'), 'mine');
});

test('a merge leaves the locks of another task\'s worktree and branch', async (t) => {
  const w = world(t);
  const other = await createWorktree(w.home, w.project, 'N-2', 1);
  const { head } = await tested(w);
  const others = [join(gitFolder(other.dir), 'index.lock'), join(gitFolder(other.dir), 'HEAD.lock'), branchLock(other.dir, other.branch)];
  for (const lock of others) writeFileSync(lock, '');
  await merges(w, head, true);
  for (const lock of others) assert.ok(there(lock), lock);
});

test('a link in a read-only folder is not followed: the read-only folder outside keeps its rights and its files', { skip: noReadOnly || noLinks }, async (t) => {
  const w = world(t);
  const outside = join(w.base, 'outside');
  lockedFolder(outside);
  const { head, dir } = await tested(w);
  // Made after the tests job, which would remove it: it is the merge's clean that is tried here.
  mkdirSync(join(dir, 'stray'));
  symlinkSync(outside, join(dir, 'stray/way-out'));
  lockedFolder(join(dir, 'stray'));
  await merges(w, head, false);
  assert.equal(lstatSync(outside).mode & 0o777, 0o555);
  assert.equal(lstatSync(join(outside, 'deeper')).mode & 0o777, 0o555);
  assert.equal(readFileSync(join(outside, 'deeper/file'), 'utf8'), 'x\n');
});

test('a clean that fails also after the folders were opened is still an error', async (t) => {
  const w = world(t);
  // Not a repository, so git refuses both times.
  await assert.rejects(cleanWorktree(w.base, '-ffdq'), GitError);
});
