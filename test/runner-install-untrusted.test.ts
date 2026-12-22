// Installing packages trusts nothing an engineer leaves behind: not the marker of what is installed, not files in a folder
// that git clean skips. And a project that has the command before it has any package file can still be built.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import { runBuild, runChecksJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { BuildPayload, CheckSpec, ChecksPayload, InstallSpec } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh } from './helpers/git.ts';

const PROJECT = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main' };
const role = { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' } as const;
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
}
function commit(dir: string, files: Record<string, string>): string {
  write(dir, files);
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'The attempt');
  return sh(dir, 'rev-parse', 'HEAD');
}
/** Commits a folder as a submodule entry, as anyone can without there being a submodule. */
function commitSubmodule(dir: string, path: string): string {
  sh(dir, 'update-index', '--add', '--cacheinfo', `160000,${sh(dir, 'rev-parse', 'HEAD')},${path}`);
  mkdirSync(join(dir, path), { recursive: true });
  sh(dir, 'commit', '-q', '-m', 'A submodule entry');
  return sh(dir, 'rev-parse', 'HEAD');
}

const WITH_PACKAGES = { '.gitignore': 'node_modules/\n', 'package.json': '{}\n', 'package-lock.json': 'v1\n' };
const WITHOUT_PACKAGES = { '.gitignore': 'node_modules/\n', 'src/first.txt': 'first\n' };

/** A project whose main line holds `files`, a runner for it, and a journal outside every worktree. */
function world(t: TestContext, files: Record<string, string>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-untrusted-')));
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const journal = join(base, 'journal');
  const main = pushCommit(remote.remote, files, 'The project');
  const home = new RunnerHome(join(base, 'runner'));
  const project = { ...PROJECT, repo_url: remote.remote };
  const lines: string[] = [];
  const written = () => (existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n') : []);
  const env = (more: Partial<JobEnv> = {}): JobEnv => ({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { lines.push(s); },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, ...more,
  });
  const task = (checks: CheckSpec[]) => ({ id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks, files: [], allow_test_edits: false });
  const check = exit0(`echo "check $(cat node_modules/installed)" >> '${journal}'`);
  const build = (install: InstallSpec): BuildPayload => ({ kind: 'build', project, attempt, task: task([check]), role, last_failure: null, max_seconds: 30, max_usd: null, install });
  const checks = (head: string, install: InstallSpec): ChecksPayload => ({
    kind: 'checks', project, attempt, task: task([check]), base_sha: main, head_sha: head, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [], install,
  });
  const worktree = () => createWorktree(home, project, 'N-1', 1);
  /** An install command that records each run and leaves a package folder. */
  const good: InstallSpec = { cmd: `echo install >> '${journal}' && mkdir -p node_modules && echo ok > node_modules/installed`, timeout_s: 30 };
  return { base, lines, written, env, build, checks, worktree, journal, good };
}
type World = ReturnType<typeof world>;

/** An engineer that looks at its folder with `before`, then writes these files and commits them. */
function withEngineer(w: World, files: Record<string, string>, before: (run: RoleRun) => void): JobEnv {
  const adapter: ProviderAdapter = { ...fakeAdapter, run: async (run) => { before(run); commit(run.cwd, files); return fakeAdapter.run({ ...run, prompt: 'FAKE-SCRIPT: {"commit": false}' }); } };
  return w.env({ adapters: registryOf([adapter]), defaultAdapter: 'fake' });
}

const noMkfifo = spawnSync('mkfifo', ['--help']).error ? 'this computer has no mkfifo' : false;

const plants: { name: string; skip: string | false; plant: (marker: string, outside: string) => void }[] = [
  { name: 'a named pipe', skip: noMkfifo, plant: (marker) => { execFileSync('mkfifo', [marker]); } },
  { name: 'a link to a file outside', skip: process.platform === 'win32' && 'links need rights there', plant: (marker, outside) => symlinkSync(outside, marker) },
  { name: 'a folder', skip: false, plant: (marker) => write(marker, { 'inside/file': 'x\n' }) },
  { name: 'a file of 1 MB', skip: false, plant: (marker) => writeFileSync(marker, 'x'.repeat(1024 * 1024)) },
];

for (const { name, skip, plant } of plants) {
  test(`${name} in the marker's place counts as not installed, and an ordinary marker is left`, { skip }, async (t) => {
    const w = world(t, WITH_PACKAGES);
    const wt = await w.worktree();
    const marker = join(sh(wt.dir, 'rev-parse', '--absolute-git-dir'), 'vibmngr-installed');
    assert.equal(await installPackages(w.env(), wt.dir, 'main', w.good), null, w.lines.join(''));
    // The right answer, so that reading through the link would count as installed.
    const right = readFileSync(marker, 'utf8');
    const outside = join(w.base, 'outside');
    writeFileSync(outside, right);
    rmSync(marker);
    plant(marker, outside);
    // Code that opens the pipe blocks the whole process, so no time limit of the test can end it: a writer does.
    const writer = spawn('sh', ['-c', 'sleep 20; [ -p "$1" ] && : > "$1"', 'sh', marker], { stdio: 'ignore' });
    t.after(() => { writer.kill(); });
    const started = Date.now();
    assert.equal(await installPackages(w.env(), wt.dir, 'main', w.good), null, w.lines.join(''));
    assert.ok(Date.now() - started < 19_000, 'did not wait for anything to be written');
    assert.equal(w.written().length, 2, 'installed again');
    assert.ok(lstatSync(marker).isFile());
    assert.equal(readFileSync(marker, 'utf8'), right);
    assert.equal(readFileSync(outside, 'utf8'), right, 'the file outside is as it was');
  });
}

test('the first install does not see a file left in a folder that the change committed as a submodule entry', async (t) => {
  const w = world(t, WITH_PACKAGES);
  const wt = await w.worktree();
  const head = commitSubmodule(wt.dir, 'node_modules');
  write(wt.dir, { 'node_modules/planted': 'x\n' });
  const install = { ...w.good, cmd: `test ! -e node_modules/planted && ${w.good.cmd}` };
  assert.equal(await installPackages(w.env(), wt.dir, 'main', install), null, w.lines.join(''));
  assert.deepEqual(w.written(), ['install']);
  assert.equal(sh(wt.dir, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(wt.dir, 'node_modules/installed'), 'utf8'), 'ok\n');
  assert.equal(sh(wt.dir, 'status', '--porcelain'), '');
});

test('no install sees a file left in a submodule folder of the main line, also the one on changed package files', async (t) => {
  const w = world(t, WITH_PACKAGES);
  const wt = await w.worktree();
  commitSubmodule(wt.dir, 'vendor/lib');
  sh(wt.dir, 'push', '-q', 'origin', 'HEAD:main');
  write(wt.dir, { 'vendor/lib/planted': 'x\n' });
  const install = { ...w.good, cmd: `test ! -e vendor/lib/planted && ${w.good.cmd}` };
  assert.equal(await installPackages(w.env(), wt.dir, 'main', install), null, w.lines.join(''));
  commit(wt.dir, { 'package-lock.json': 'v2\n' });
  write(wt.dir, { 'vendor/lib/planted': 'x\n' });
  assert.equal(await installPackages(w.env(), wt.dir, 'main', install), null, w.lines.join(''));
  assert.deepEqual(w.written(), ['install', 'install']);
  assert.equal(sh(wt.dir, 'status', '--porcelain'), '');
});

const passedOver = /this project has no package files yet, so the work goes on without packages/;

for (const { name, cmd, said } of [
  { name: 'fails', cmd: 'mkdir -p node_modules && echo x > node_modules/half && echo x > stray.txt && echo nothing to install; exit 254', said: /ended with exit 254\. The end of its output:\nnothing to install/ },
  { name: 'leaves files for git', cmd: 'mkdir -p node_modules && echo x > node_modules/half && echo x > stray.txt && echo x > src/first.txt', said: /left files that git would commit: src\/first\.txt, stray\.txt/ },
]) {
  test(`with no package files, a command that ${name} does not stop the build, and nothing it left stays`, async (t) => {
    const w = world(t, WITHOUT_PACKAGES);
    let seen: string | null = null;
    const env = withEngineer(w, { 'src/mine.txt': 'mine\n' }, (run) => { seen = sh(run.cwd, 'status', '--porcelain', '--ignored') + readFileSync(join(run.cwd, 'src/first.txt'), 'utf8'); });
    const built = await runBuild(env, w.build({ cmd, timeout_s: 30 }));
    assert.equal(built.outcome, 'ok', w.lines.join(''));
    assert.equal(seen, 'first\n', 'the engineer started in a clean folder');
    assert.match(w.lines.join(''), said);
    assert.match(w.lines.join(''), passedOver);
  });
}

test('with no package files a failed install leaves no marker, so it is tried again', async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const wt = await w.worktree();
  const install = { cmd: `echo try >> '${w.journal}'; exit 1`, timeout_s: 30 };
  assert.equal(await installPackages(w.env(), wt.dir, 'main', install), null);
  assert.equal(await installPackages(w.env(), wt.dir, 'main', install), null);
  assert.deepEqual(w.written(), ['try', 'try']);
  assert.equal(existsSync(join(sh(wt.dir, 'rev-parse', '--absolute-git-dir'), 'vibmngr-installed')), false);
});

test('with no package files a job that was stopped does not go on', async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const wt = await w.worktree();
  const stop = new AbortController();
  stop.abort();
  assert.match((await installPackages(w.env({ signal: stop.signal }), wt.dir, 'main', w.good))!, /could not be installed/);
  assert.doesNotMatch(w.lines.join(''), passedOver);
});

test('a change that adds the first package file is installed on its files before its checks', async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const wt = await w.worktree();
  const head = commit(wt.dir, { 'package.json': '{}\n' });
  const install = { ...w.good, cmd: `test -f package.json && ${w.good.cmd}` };
  assert.deepEqual(await runChecksJob(w.env(), w.checks(head, install)), { outcome: 'passed' }, w.lines.join(''));
  assert.deepEqual(w.written(), ['install', 'check ok']);
  assert.match(w.lines.join(''), passedOver);
});

test('when the install on the first package file fails, the tests could not run and none ran', async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  const wt = await w.worktree();
  const head = commit(wt.dir, { 'package.json': '{}\n' });
  const install = { cmd: `echo "try $(ls package.json 2>/dev/null)" >> '${w.journal}'; exit 7`, timeout_s: 30 };
  const result = await runChecksJob(w.env(), w.checks(head, install));
  assert.equal(result.outcome, 'could_not_run');
  assert.match(result.detail!, /ended with exit 7/);
  assert.deepEqual(w.written(), ['try ', 'try package.json'], 'main line first, then the change, and no check');
});

test('with no package files a command that works is used, and what it installed is there for the build', async (t) => {
  const w = world(t, WITHOUT_PACKAGES);
  let installed = '';
  const env = withEngineer(w, { 'src/mine.txt': 'mine\n' }, (run) => { installed = readFileSync(join(run.cwd, 'node_modules/installed'), 'utf8'); });
  assert.equal((await runBuild(env, w.build(w.good))).outcome, 'ok', w.lines.join(''));
  assert.equal(installed, 'ok\n');
  assert.deepEqual(w.written(), ['install']);
  assert.doesNotMatch(w.lines.join(''), passedOver);
});

test('with a package file on the main line a failing install still stops the work, also when the change removes it', async (t) => {
  const w = world(t, WITH_PACKAGES);
  const install = { cmd: 'exit 7', timeout_s: 30 };
  let asked = false;
  const build = await runBuild(withEngineer(w, {}, () => { asked = true; }), w.build(install));
  assert.equal(build.outcome, 'env_failed');
  assert.equal(asked, false);
  const wt = await w.worktree();
  sh(wt.dir, 'rm', '-q', 'package.json', 'package-lock.json');
  sh(wt.dir, 'commit', '-q', '-m', 'No packages any more');
  assert.match((await installPackages(w.env(), wt.dir, 'main', install))!, /ended with exit 7/);
  assert.doesNotMatch(w.lines.join(''), passedOver);
});
