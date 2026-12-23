// What a build can leave behind in its worktree and git folders does not throw the finished change away: the locks of a
// git command that was killed, and folders a package tool made read-only.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree, discardAttempt, openFolders, removeKilledLocks } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import { runBuild, runChecksJob, runMerge } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { BuildPayload, CheckSpec, ChecksPayload, InstallSpec, MergePayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh } from './helpers/git.ts';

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
/** A folder holding a file, with these rights. */
function lockedFolder(dir: string, mode = 0o555): void {
  write(dir, { 'deeper/file': 'x\n' });
  chmodSync(join(dir, 'deeper'), mode);
  chmodSync(dir, mode);
}
const gitFolder = (dir: string) => sh(dir, 'rev-parse', '--absolute-git-dir');
const cloneFolder = (dir: string) => sh(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
const branchLock = (dir: string, branch: string) => join(cloneFolder(dir), 'refs', 'heads', `${branch}.lock`);
const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

const WITH_PACKAGES = { '.gitignore': 'node_modules/\n', 'package.json': '{}\n', 'package-lock.json': 'v1\n', 'src/first.txt': 'first\n' };
const WITHOUT_PACKAGES = { '.gitignore': 'node_modules/\n', 'src/first.txt': 'first\n' };

/** A project whose main line holds `files`, a runner for it, and a journal outside every worktree. */
function world(t: TestContext, files: Record<string, string>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-left-')));
  const remote = makeRemote();
  t.after(() => { remote.close(); openFolders(base); rmSync(base, { recursive: true, force: true }); });
  const journal = join(base, 'journal');
  const main = pushCommit(remote.remote, files, 'The project');
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const lines: string[] = [];
  const written = () => (existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n') : []);
  const env = (more: Partial<JobEnv> = {}): JobEnv => ({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { lines.push(s); },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, ...more,
  });
  /** An install command that records each run and leaves a package folder. */
  const good: InstallSpec = { cmd: `echo install >> '${journal}' && mkdir -p node_modules && echo ok > node_modules/installed`, timeout_s: 30 };
  const check: CheckSpec = { cmd: `test -f src/mine.txt && echo check >> '${journal}'`, expect: 'exit0' };
  const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [check], files: [], allow_test_edits: false };
  const build = (install?: InstallSpec): BuildPayload => ({ kind: 'build', project, attempt, task, role, last_failure: null, max_seconds: 30, max_usd: null, install });
  const checks = (head: string, install?: InstallSpec): ChecksPayload => ({
    kind: 'checks', project, attempt, task, base_sha: main, head_sha: head, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [], install,
  });
  const merge = (head: string): MergePayload => ({ kind: 'merge', project, attempt, task, head_sha: head, project_stage: 'development' });
  const worktree = (id = 'N-1') => createWorktree(home, project, id, 1);
  /** An engineer that commits its change and then does `leave` in its folder. */
  const engineer = (leave: (dir: string) => void): JobEnv => {
    const adapter: ProviderAdapter = { ...fakeAdapter, run: async (run) => { commit(run.cwd, { 'src/mine.txt': 'mine\n' }); leave(run.cwd); return fakeAdapter.run({ ...run, prompt: 'FAKE-SCRIPT: {"commit": false}' }); } };
    return env({ adapters: registryOf([adapter]), defaultAdapter: 'fake' });
  };
  return { base, remote, home, project, lines, written, env, engineer, build, checks, merge, worktree, journal, good, main };
}
type World = ReturnType<typeof world>;

/** Builds with an engineer that does `leave`, and returns the built commit and its worktree. */
async function built(w: World, leave: (dir: string) => void, install?: InstallSpec) {
  const result = await runBuild(w.engineer(leave), w.build(install));
  assert.equal(result.outcome, 'ok', w.lines.join(''));
  return { head: result.head_sha!, dir: w.home.worktreeDir(w.project, 'N-1', 1) };
}

const locks: { name: string; skip: string | false; leave: (lock: string, outside: string) => void }[] = [
  { name: 'a file', skip: false, leave: (lock) => writeFileSync(lock, '') },
  { name: 'a link to a file outside', skip: noLinks, leave: (lock, outside) => symlinkSync(outside, lock) },
  { name: 'a folder', skip: false, leave: (lock) => write(lock, { 'inside/file': 'x\n' }) },
];

for (const { name, skip, leave } of locks) {
  test(`index.lock left as ${name}: the packages are installed and the tests run and pass`, { skip }, async (t) => {
    const w = world(t, WITH_PACKAGES);
    const outside = join(w.base, 'outside');
    writeFileSync(outside, 'keep\n');
    const plant = (dir: string) => leave(join(gitFolder(dir), 'index.lock'), outside);
    const { head, dir } = await built(w, plant, w.good);
    assert.equal(there(join(gitFolder(dir), 'index.lock')), false, 'gone right after the run');
    // Left again, as by a runner that was stopped in the middle of a git command: the install removes it with the index.
    plant(dir);
    assert.deepEqual(await runChecksJob(w.env(), w.checks(head, w.good)), { outcome: 'passed' }, w.lines.join(''));
    assert.deepEqual(w.written(), ['install', 'install', 'check']);
    assert.equal(readFileSync(outside, 'utf8'), 'keep\n');
  });

  for (const moved of [false, true]) {
    test(`index.lock left as ${name}, no install command: the change is merged${moved ? ' after a rebase' : ''}`, { skip }, async (t) => {
      const w = world(t, WITHOUT_PACKAGES);
      const outside = join(w.base, 'outside');
      writeFileSync(outside, 'keep\n');
      const { head } = await built(w, (dir) => leave(join(gitFolder(dir), 'index.lock'), outside));
      assert.deepEqual(await runChecksJob(w.env(), w.checks(head)), { outcome: 'passed' }, w.lines.join(''));
      if (moved) pushCommit(w.remote.remote, { 'src/newer.txt': 'newer\n' }, 'Newer work');
      const merged = await runMerge(w.env(), w.merge(head));
      assert.equal(merged.outcome, 'merged', w.lines.join(''));
      assert.equal(merged.sha === head, !moved);
      assert.equal(sh(w.remote.remote, 'show', 'main:src/mine.txt'), 'mine');
      assert.equal(readFileSync(outside, 'utf8'), 'keep\n');
    });
  }
}

test('HEAD.lock and the lock of the attempt\'s branch are removed, and the change is merged after a rebase', async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const { head } = await built(w, (dir) => {
    writeFileSync(join(gitFolder(dir), 'HEAD.lock'), '');
    writeFileSync(branchLock(dir, attempt.branch), '');
  });
  pushCommit(w.remote.remote, { 'src/newer.txt': 'newer\n' }, 'Newer work');
  assert.equal((await runMerge(w.env(), w.merge(head))).outcome, 'merged', w.lines.join(''));
  assert.equal(sh(w.remote.remote, 'show', 'main:src/mine.txt'), 'mine');
});

test('the locks of another worktree, of other branches and the other locks of the clone stay', async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const other = await w.worktree('N-2');
  const others = [
    join(gitFolder(other.dir), 'index.lock'),
    join(gitFolder(other.dir), 'HEAD.lock'),
    branchLock(other.dir, other.branch),
    branchLock(other.dir, 'loop/N-1-a2'),
    branchLock(other.dir, 'main'),
    join(cloneFolder(other.dir), 'config.lock'),
  ];
  await built(w, () => { for (const lock of others) { mkdirSync(dirname(lock), { recursive: true }); writeFileSync(lock, ''); } });
  for (const lock of others) assert.ok(there(lock), lock);
});

test('a folder of branches that was made a link does not lead to a lock somewhere else', { skip: noLinks }, async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const wt = await w.worktree();
  const branches = dirname(branchLock(wt.dir, wt.branch));
  const elsewhere = join(w.base, 'elsewhere');
  renameSync(branches, elsewhere);
  symlinkSync(elsewhere, branches);
  writeFileSync(join(elsewhere, 'N-1-a1.lock'), '');
  await removeKilledLocks(wt.dir, wt.branch);
  assert.ok(there(join(elsewhere, 'N-1-a1.lock')));
});

for (const mode of [0o555, 0o600, 0o000]) {
  test(`a folder with rights ${mode.toString(8).padStart(3, '0')} left by the engineer: the install starts from clean files and the tests run`, { skip: noReadOnly }, async (t) => {
    const w = world(t, WITH_PACKAGES);
    const install = { ...w.good, cmd: `test ! -e node_modules/kept && test ! -e stray && ${w.good.cmd}` };
    const { head, dir } = await built(w, (d) => { lockedFolder(join(d, 'node_modules/kept'), mode); lockedFolder(join(d, 'stray'), mode); }, install);
    assert.deepEqual(await runChecksJob(w.env(), w.checks(head, install)), { outcome: 'passed' }, w.lines.join(''));
    assert.deepEqual(w.written(), ['install', 'install', 'check']);
    assert.equal(there(join(dir, 'stray')), false);
  });
}

test('with no package files, a failed install that leaves a read-only folder does not stop the build, and nothing stays', { skip: noReadOnly }, async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const cmd = 'mkdir -p node_modules/kept && echo x > node_modules/kept/file && chmod 555 node_modules/kept; exit 254';
  let found = true;
  const result = await runBuild(w.engineer((dir) => { found = there(join(dir, 'node_modules')); }), w.build({ cmd, timeout_s: 30 }));
  assert.equal(result.outcome, 'ok', w.lines.join(''));
  assert.equal(found, false, 'the engineer started without what the install left');
  assert.match(w.lines.join(''), /this project has no package files yet/);
});

test('a link to a read-only folder outside is not followed: that folder keeps its rights and its files', { skip: noReadOnly || noLinks }, async (t) => {
  const w = world(t, WITH_PACKAGES);
  const outside = join(w.base, 'outside');
  lockedFolder(outside);
  const leave = (dir: string) => { lockedFolder(join(dir, 'node_modules/kept')); symlinkSync(outside, join(dir, 'node_modules/way-out')); };
  const untouched = () => {
    assert.equal(lstatSync(outside).mode & 0o777, 0o555);
    assert.equal(lstatSync(join(outside, 'deeper')).mode & 0o777, 0o555);
    assert.equal(readFileSync(join(outside, 'deeper/file'), 'utf8'), 'x\n');
  };
  const wt = await w.worktree();
  leave(wt.dir);
  assert.equal(await installPackages(w.env(), wt.dir, 'main', w.good), null, w.lines.join(''));
  assert.equal(there(join(wt.dir, 'node_modules/way-out')), false);
  untouched();
  leave(wt.dir);
  await discardAttempt(w.home, w.project, 'N-1', 1, Date.now());
  assert.equal(there(wt.dir), false);
  untouched();
});

for (const { name, leave } of [
  { name: 'a read-only folder', leave: (dir: string) => lockedFolder(join(dir, 'node_modules/kept')) },
  { name: 'files and was made read-only itself', leave: (dir: string) => { write(dir, { 'node_modules/file': 'x\n' }); chmodSync(dir, 0o555); } },
]) {
  test(`discarding an attempt whose worktree holds ${name} removes all of it and keeps its commit`, { skip: noReadOnly }, async (t) => {
    const w = world(t, WITHOUT_PACKAGES);
    const wt = await w.worktree();
    const head = commit(wt.dir, { 'src/mine.txt': 'mine\n' });
    leave(wt.dir);
    const kept = await discardAttempt(w.home, w.project, 'N-1', 1, 1000);
    assert.equal(there(wt.dir), false);
    assert.equal(kept, 'refs/attempts/N-1/1000');
    assert.equal(sh(w.home.repoDir(w.project), 'rev-parse', kept!), head);
  });
}

test('an install command that the system stopped gives a reason that ends with one full stop', async (t) => {
  const w = world(t, WITH_PACKAGES);
  const wt = await w.worktree();
  const why = await installPackages(w.env(), wt.dir, 'main', { cmd: 'exit 137', timeout_s: 30 });
  assert.match(why!, /the computer may have run out of memory\./);
  assert.doesNotMatch(why!, /\.\./);
});
