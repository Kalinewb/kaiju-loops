// A test result counts only in a clean, repeatable environment: after a build the project's packages are installed again,
// so the checks never run on a packages folder, or trust a note of what is installed, that the engineer left behind.
// No case needs a sandbox: the runner runs as on a system without one.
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
function commit(dir: string, files: Record<string, string>): void {
  write(dir, files);
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'The attempt');
}
const markerOf = (dir: string) => join(sh(dir, 'rev-parse', '--absolute-git-dir'), 'vibmngr-installed');

/** A project with packages on its main line, and a journal outside every worktree of what was installed and checked. */
function world(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-after-build-')));
  const remote = makeRemote();
  t.after(() => { remote.close(); rmSync(base, { recursive: true, force: true }); });
  const journal = join(base, 'journal');
  const main = pushCommit(remote.remote, { '.gitignore': 'node_modules/\n', 'package.json': '{}\n', 'package-lock.json': 'v1\n' }, 'A project with packages');
  const home = new RunnerHome(join(base, 'runner'));
  const project = { ...PROJECT, repo_url: remote.remote };
  const install: InstallSpec = { cmd: `mkdir -p node_modules && cp package-lock.json node_modules/installed && echo "install $(cat package-lock.json)" >> '${journal}'`, timeout_s: 30 };
  const lines: string[] = [];
  const written = () => (existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n') : []);
  const env = (more: Partial<JobEnv> = {}): JobEnv => ({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { lines.push(s); },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, ...more,
  });
  const task = (checks: CheckSpec[]) => ({ id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks, files: [], allow_test_edits: false });
  /** A check that writes down which lock file its packages came from. */
  const check = exit0(`echo "check $(cat node_modules/installed)" >> '${journal}'`);
  const build = (more: Partial<BuildPayload> = {}): BuildPayload => ({ kind: 'build', project, attempt, task: task([check]), role, last_failure: null, max_seconds: 30, max_usd: null, install, ...more });
  const checks = (head: string, list: CheckSpec[] = [check], more: Partial<ChecksPayload> = {}): ChecksPayload => ({
    kind: 'checks', project, attempt, task: task(list), base_sha: main, head_sha: head, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [], install, ...more,
  });
  return { base, home, project, install, lines, written, env, check, build, checks, journal };
}
type World = ReturnType<typeof world>;

/** An engineer that commits `files` and then leaves behind what `leave` does in its folder. */
function engineer(w: World, files: Record<string, string>, leave: (run: RoleRun) => void = () => {}): JobEnv {
  const adapter: ProviderAdapter = { ...fakeAdapter, run: async (run) => { commit(run.cwd, files); leave(run); return fakeAdapter.run({ ...run, prompt: 'FAKE-SCRIPT: {"commit": false}' }); } };
  return w.env({ adapters: registryOf([adapter]), defaultAdapter: 'fake' });
}

async function built(w: World, env: JobEnv, more: Partial<BuildPayload> = {}): Promise<string> {
  const result = await runBuild(env, w.build(more));
  assert.equal(result.outcome, 'ok', w.lines.join(''));
  return result.head_sha!;
}

const MINE = { 'src/mine.txt': 'mine\n' };

test('what the engineer changed or added in the packages folder, without recording it, is gone before the checks', async (t) => {
  const w = world(t);
  const env = engineer(w, MINE, (run) => write(run.cwd, { 'node_modules/installed': 'by hand\n', 'node_modules/added/index.js': '\n' }));
  const head = await built(w, env);
  assert.deepEqual(await runChecksJob(env, w.checks(head)), { outcome: 'passed' }, w.lines.join(''));
  assert.deepEqual(w.written(), ['install v1', 'install v1', 'check v1']);
  const needsIt = await runChecksJob(env, w.checks(head, [exit0('test -e node_modules/added/index.js')]));
  assert.equal(needsIt.outcome, 'failed', w.lines.join(''));
});

test('a marker the engineer wrote for its changed lock file does not count as installed', async (t) => {
  const w = world(t);
  // What a finished install of the new lock file leaves in the marker, taken from another worktree.
  const other = await createWorktree(w.home, w.project, 'N-2', 1);
  commit(other.dir, { 'package-lock.json': 'v2\n' });
  assert.equal(await installPackages(w.env(), other.dir, 'main', w.install), null, w.lines.join(''));
  const finished = readFileSync(markerOf(other.dir), 'utf8');
  rmSync(w.journal);

  let marker = '';
  const env = engineer(w, { 'package-lock.json': 'v2\n' }, (run) => { marker = markerOf(run.cwd); writeFileSync(marker, finished); });
  const head = await built(w, env);
  assert.deepEqual(await runChecksJob(env, w.checks(head)), { outcome: 'passed' }, w.lines.join(''));
  assert.deepEqual(w.written(), ['install v1', 'install v2', 'check v2']);
  assert.equal(readFileSync(marker, 'utf8'), finished, 'the forged value was the right one');
});

const noMkfifo = spawnSync('mkfifo', ['--help']).error ? 'this computer has no mkfifo' : false;
const noLinks = process.platform === 'win32' && 'links need rights there';

const plants: { name: string; skip: string | false; plant: (marker: string, outside: string) => void }[] = [
  { name: 'a folder', skip: false, plant: (marker) => write(marker, { 'inside/file': 'x\n' }) },
  { name: 'a folder that holds a link to a file outside', skip: noLinks, plant: (marker, outside) => { mkdirSync(marker); symlinkSync(outside, join(marker, 'link')); } },
  { name: 'a link to a file outside', skip: noLinks, plant: (marker, outside) => symlinkSync(outside, marker) },
  { name: 'a named pipe', skip: noMkfifo, plant: (marker) => { execFileSync('mkfifo', [marker]); } },
];

for (const { name, skip, plant } of plants) {
  test(`${name} in the marker's place: the build and the checks end normally, after a new install`, { skip }, async (t) => {
    const w = world(t);
    const outside = join(w.base, 'outside');
    writeFileSync(outside, 'as it was\n');
    let marker = '';
    const env = engineer(w, MINE, (run) => {
      marker = markerOf(run.cwd);
      rmSync(marker);
      plant(marker, outside);
      // Code that opens a pipe blocks the whole process, so no time limit of the test can end it: a writer does.
      const writer = spawn('sh', ['-c', 'sleep 20; [ -p "$1" ] && : > "$1"', 'sh', marker], { stdio: 'ignore' });
      t.after(() => { writer.kill(); });
    });
    const started = Date.now();
    const head = await built(w, env);
    assert.ok(Date.now() - started < 19_000, 'did not wait for anything to be written');
    assert.deepEqual(await runChecksJob(env, w.checks(head)), { outcome: 'passed' }, w.lines.join(''));
    assert.deepEqual(w.written(), ['install v1', 'install v1', 'check v1']);
    assert.ok(lstatSync(marker).isFile());
    assert.equal(readFileSync(outside, 'utf8'), 'as it was\n', 'the file outside is unchanged');
  });
}

test('a second checks run in the same worktree installs nothing more', async (t) => {
  const w = world(t);
  const env = engineer(w, MINE);
  const head = await built(w, env);
  assert.deepEqual(await runChecksJob(env, w.checks(head)), { outcome: 'passed' }, w.lines.join(''));
  // Another command, so that it runs and the first run's kept pass does not stand for it.
  const other = exit0(`echo "again $(cat node_modules/installed)" >> '${w.journal}'`);
  assert.deepEqual(await runChecksJob(env, w.checks(head, [other])), { outcome: 'passed' }, w.lines.join(''));
  assert.deepEqual(w.written(), ['install v1', 'install v1', 'check v1', 'again v1']);
});

test('when the install after the build fails, the tests could not run and none ran', async (t) => {
  const w = world(t);
  const broken = join(w.base, 'broken');
  const install = { ...w.install, cmd: `test ! -e '${broken}' || exit 7; ${w.install.cmd}` };
  const env = engineer(w, MINE, () => writeFileSync(broken, ''));
  const head = await built(w, env, { install });
  const result = await runChecksJob(env, w.checks(head, [w.check], { install }));
  assert.equal(result.outcome, 'could_not_run', w.lines.join(''));
  assert.match(result.detail!, /ended with exit 7/);
  assert.deepEqual(w.written(), ['install v1'], 'no check ran');
});

test('a project without an install command: nothing is installed or removed, and no marker is written', async (t) => {
  const w = world(t);
  let marker = '';
  const env = engineer(w, MINE, (run) => { marker = markerOf(run.cwd); write(run.cwd, { 'node_modules/installed': 'by hand\n' }); });
  const head = await built(w, env, { install: undefined });
  assert.equal(existsSync(marker), false);
  assert.deepEqual(await runChecksJob(env, w.checks(head, [w.check], { install: undefined })), { outcome: 'passed' }, w.lines.join(''));
  assert.deepEqual(w.written(), ['check by hand']);
  assert.equal(existsSync(marker), false);
});
