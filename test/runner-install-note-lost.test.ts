// The note to install the packages again (runner/install.ts) may be impossible to write: the engineer can write the folder
// it is kept in. A run that did not end well keeps its own result then, one that ended well does not count, and either
// way the attempt is discarded. No case needs a sandbox: the runner runs as on a system without one.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult, RoleRun } from '../runner/adapters/types.ts';
import { RunnerHome, openFolders } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import { runBuild, runChecksJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { BuildPayload, ChecksPayload, InstallSpec } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh } from './helpers/git.ts';

const PROJECT = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main' };
const role = { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' } as const;
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [{ cmd: 'true', expect: 'exit0' as const }], files: [], allow_test_edits: false };
// Rights do not stop root, and Windows has no such rights.
const skip = process.platform === 'win32' || process.getuid?.() === 0 ? 'folder rights do not stop this user' : false;

function world(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-note-lost-')));
  const remote = makeRemote();
  t.after(() => { openFolders(base); remote.close(); rmSync(base, { recursive: true, force: true }); });
  pushCommit(remote.remote, { '.gitignore': 'node_modules/\n', 'package.json': '{}\n' }, 'A project with packages');
  const home = new RunnerHome(join(base, 'runner'));
  const project = { ...PROJECT, repo_url: remote.remote };
  const install: InstallSpec = { cmd: 'mkdir -p node_modules', timeout_s: 30 };
  const lines: string[] = [];
  const env = (more: Partial<JobEnv> = {}): JobEnv => ({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: () => {}, log: (s) => { lines.push(s); },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' }, ...more,
  });
  const build: BuildPayload = { kind: 'build', project, attempt, task, role, last_failure: null, max_seconds: 30, max_usd: null, install };
  return { home, project, install, lines, env, build };
}

/** Puts a folder in the marker's place that holds a file nobody without root's rights can remove. */
function block(run: RoleRun): void {
  const marker = join(sh(run.cwd, 'rev-parse', '--absolute-git-dir'), 'vibmngr-installed');
  rmSync(marker, { force: true });
  mkdirSync(join(marker, 'kept'), { recursive: true });
  writeFileSync(join(marker, 'kept', 'file'), 'x\n');
  chmodSync(join(marker, 'kept'), 0o500);
}

/** An engineer that commits a file, blocks the note, and ends with `end` in place of the fake provider's result. */
function engineer(end: Partial<RoleResult> = {}, commit = true): ProviderAdapter {
  return {
    ...fakeAdapter,
    run: async (run) => {
      if (commit) {
        mkdirSync(dirname(join(run.cwd, 'src/mine.txt')), { recursive: true });
        writeFileSync(join(run.cwd, 'src/mine.txt'), 'mine\n');
        sh(run.cwd, 'add', '-A'); sh(run.cwd, 'commit', '-q', '-m', 'The attempt');
      }
      block(run);
      return { ...await fakeAdapter.run({ ...run, prompt: 'FAKE-SCRIPT: {"commit": false}' }), ...end };
    },
  };
}

async function build(t: TestContext, adapter: ProviderAdapter) {
  const w = world(t);
  const result = await runBuild(w.env({ adapters: registryOf([adapter]), defaultAdapter: 'fake' }), w.build);
  const log = w.lines.join('');
  assert.equal(existsSync(w.home.worktreeDir(w.project, 'N-1', 1)), false, `the worktree is gone\n${log}`);
  assert.equal(sh(w.home.repoDir(w.project), 'branch', '--list', attempt.branch), '', `the branch is gone\n${log}`);
  const said = log.split('\n').filter((line) => line.includes('The note to install the packages again could not be written'));
  assert.equal(said.length, 1, log);
  assert.match(said[0], /EACCES|ENOTEMPTY|EPERM/, 'the line says why');
  return { w, result };
}

test('a usage limit is kept when the note cannot be written', { skip }, async (t) => {
  const { result } = await build(t, engineer({ state: 'limit', limit: { window: 'five_hour', resetsAt: 1234, tech: 'used up' } }));
  assert.deepEqual(result, { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: 1234, tech: 'used up' }, detail: 'used up' });
});

for (const state of ['aborted', 'error', 'timeout'] as const) {
  test(`a run that ended as ${state} keeps that result`, { skip }, async (t) => {
    const { result } = await build(t, engineer({ state, text: 'why it ended' }));
    assert.deepEqual(result, { outcome: state, files_changed: [], detail: 'why it ended' });
  });
}

test('a question is kept when the note cannot be written', { skip }, async (t) => {
  const { result } = await build(t, engineer({ structured: { needs_you: 'Which one?' } }));
  assert.deepEqual(result, { outcome: 'needs_you', files_changed: [], question: 'Which one?' });
});

test('a run without a commit keeps that result', { skip }, async (t) => {
  const { result } = await build(t, engineer({}, false));
  assert.equal(result.outcome, 'no_change');
});

test('a run that ended well does not count, and says why', { skip }, async (t) => {
  const { w, result } = await build(t, engineer());
  assert.equal(result.outcome, 'env_failed', w.lines.join(''));
  assert.match(result.detail!, /note to install the packages again could not be written.*(EACCES|ENOTEMPTY|EPERM)/s);
  const kept = sh(w.home.repoDir(w.project), 'for-each-ref', 'refs/attempts/N-1');
  assert.notEqual(kept, '', 'the commits are kept, as for every discarded attempt');
});

test('the same attempt can be built again after it was discarded', { skip }, async (t) => {
  const { w } = await build(t, engineer());
  const result = await runBuild(w.env({ adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake' }), w.build);
  assert.notEqual(result.outcome, 'env_failed', w.lines.join(''));
});

test('the log line of the install after a build differs from that of the first and says why', async (t) => {
  const w = world(t);
  const adapter: ProviderAdapter = { ...fakeAdapter };
  const env = w.env({ adapters: registryOf([adapter]), defaultAdapter: 'fake' });
  const built = await runBuild(env, w.build);
  assert.equal(built.outcome, 'ok', w.lines.join(''));
  const first = w.lines.filter((line) => line.startsWith('install: installing'));
  w.lines.length = 0;
  const checks: ChecksPayload = {
    kind: 'checks', project: w.project, attempt, task, base_sha: built.base_sha!, head_sha: built.head_sha!, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [], install: w.install,
  };
  assert.deepEqual(await runChecksJob(env, checks), { outcome: 'passed' }, w.lines.join(''));
  const second = w.lines.filter((line) => line.startsWith('install: installing'));
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.notEqual(second[0], first[0]);
  assert.doesNotMatch(first[0], /again/);
  assert.match(second[0], /again, because the build may have changed them/);
  // Nothing to say "again" about once it is installed.
  w.lines.length = 0;
  assert.equal(await installPackages(env, w.home.worktreeDir(w.project, 'N-1', 1), 'main', w.install), null);
  assert.deepEqual(w.lines, []);
});
