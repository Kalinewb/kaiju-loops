// A job's result is kept when its attempt cannot be cleared away, and a build that breaks off is cleared away too.
// Clearing is made to fail with a ref named like the folder the attempt's commits are kept in: that stops root as well.
// No case needs a sandbox: the runner runs as on a system without one.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { registryOf } from '../runner/adapters/index.ts';
import type { ProviderAdapter, RoleResult } from '../runner/adapters/types.ts';
import { RunnerHome, openFolders } from '../runner/git.ts';
import { runBuild, runChecksJob, runMerge, runReview } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { BuildPayload, ChecksPayload, InstallSpec, MergePayload, ReviewPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh } from './helpers/git.ts';

const role = { provider_kind: 'fake', model: null, tier: 'standard', effort: 'medium' } as const;
const attempt = { id: 'a1', n: 1, branch: 'loop/N-1-a1' };
const task = { id: 'N-1', title: 'Add a thing', body: 'Add it.', hint: null, checks: [{ cmd: 'true', expect: 'exit0' as const }], files: [], allow_test_edits: false };
const CLEARING = 'what this attempt left on the computer could not be cleared away: ';

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** An engineer that commits one file, then does `then` in its folder, and ends with `end` in place of the fake result. */
function engineer(end: Partial<RoleResult> = {}, then: (dir: string) => void = () => {}, text = 'mine\n'): ProviderAdapter {
  return {
    ...fakeAdapter,
    run: async (run) => {
      write(run.cwd, 'src/mine.txt', text);
      sh(run.cwd, 'add', '-A'); sh(run.cwd, 'commit', '-q', '-m', 'The attempt');
      then(run.cwd);
      return { ...await fakeAdapter.run({ ...run, prompt: 'FAKE-SCRIPT: {"commit": false}' }), ...end };
    },
  };
}

/** From here on the attempt cannot be discarded: git cannot make refs/attempts/N-1/<time> beside this ref. */
const block = (dir: string) => { sh(dir, 'update-ref', 'refs/attempts/N-1', 'HEAD'); };

function world(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vibmngr-kept-')));
  const remote = makeRemote();
  t.after(() => { openFolders(base); remote.close(); rmSync(base, { recursive: true, force: true }); });
  const main = pushCommit(remote.remote, { 'src/first.txt': 'first\n', 'package.json': '{}\n' }, 'The project');
  const home = new RunnerHome(join(base, 'runner'));
  const project = { id: 'p1', key: 'N', name: 'Notch', main_branch: 'main', repo_url: remote.remote };
  const lines: string[] = [];
  const env = (adapter: ProviderAdapter = fakeAdapter): JobEnv => ({
    home, adapters: registryOf([adapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: (s) => { lines.push(s); },
    signal: new AbortController().signal, now: Date.now, sandbox: { platform: 'darwin' },
  });
  const build: BuildPayload = { kind: 'build', project, attempt, task, role, last_failure: null, max_seconds: 30, max_usd: null };
  const checks = (head: string, more: Partial<ChecksPayload> = {}): ChecksPayload => ({
    kind: 'checks', project, attempt, task, base_sha: main, head_sha: head, timeout_s: 30,
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [], ...more,
  });
  const review = (head: string): ReviewPayload => ({ kind: 'review', project, attempt, task, base_sha: main, head_sha: head, role, max_seconds: 30, max_usd: null });
  const merge = (head: string): MergePayload => ({ kind: 'merge', project, attempt, task, head_sha: head, project_stage: 'development' });
  /** One line says that clearing failed, and why; it names the ref that stood in the way. */
  const said = () => {
    const found = lines.join('').split('\n').filter((line) => line.startsWith(CLEARING));
    assert.equal(found.length, 1, lines.join(''));
    assert.match(found[0], /refs\/attempts\/N-1/, 'the line says why');
  };
  /** A finished build whose attempt cannot be discarded from here on. */
  const built = async (text?: string) => {
    const result = await runBuild(env(engineer({}, () => {}, text)), build);
    assert.equal(result.outcome, 'ok', lines.join(''));
    block(home.worktreeDir(project, 'N-1', 1));
    lines.length = 0;
    return result.head_sha!;
  };
  return { remote, home, project, lines, env, build, checks, review, merge, said, built };
}

test('a build that ended in a usage limit keeps that result', async (t) => {
  const w = world(t);
  const limit = { window: 'five_hour' as const, resetsAt: 1234, tech: 'used up' };
  const result = await runBuild(w.env(engineer({ state: 'limit', limit }, block)), w.build);
  assert.deepEqual(result, { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: 1234, tech: 'used up' }, detail: 'used up' });
  w.said();
});

test('a failed check keeps its result', async (t) => {
  const w = world(t);
  const head = await w.built();
  const result = await runChecksJob(w.env(), w.checks(head, { task: { ...task, checks: [{ cmd: 'false', expect: 'exit0' }] } }));
  assert.equal(result.outcome, 'failed', w.lines.join(''));
  assert.equal(result.failed!.cmd, 'false');
  w.said();
});

test('a change the rules refused keeps that result', async (t) => {
  const w = world(t);
  const head = await w.built();
  const result = await runChecksJob(w.env(), w.checks(head, { protectedGlobs: ['src/**'] }));
  assert.equal(result.outcome, 'blocked', w.lines.join(''));
  w.said();
});

test('a failed install before the tests keeps its reason and clears nothing away', async (t) => {
  const w = world(t);
  const head = await w.built();
  const install: InstallSpec = { cmd: 'exit 7', timeout_s: 30 };
  const result = await runChecksJob(w.env(), w.checks(head, { install }));
  assert.equal(result.outcome, 'could_not_run', w.lines.join(''));
  assert.match(result.detail!, /packages could not be installed: "exit 7"/);
  assert.doesNotMatch(w.lines.join(''), new RegExp(CLEARING), 'the change is kept for the tests to run again');
});

test('a review that refuses keeps its verdict', async (t) => {
  const w = world(t);
  const head = await w.built();
  const findings = [{ severity: 'blocking', text: 'Wrong.' }];
  const reviewer: ProviderAdapter = { ...fakeAdapter, run: async (run) => ({ ...await fakeAdapter.run({ ...run, prompt: 'FAKE-SCRIPT: {"commit": false}' }), state: 'ok', structured: { pass: false, summary: 'No.', findings } }) };
  const result = await runReview(w.env(reviewer), w.review(head));
  assert.deepEqual(result, { outcome: 'ok', verdict: { pass: false, blocking: 1, findings, summary: 'No.' } });
  w.said();
});

test('a change too big to review keeps that verdict', async (t) => {
  const w = world(t);
  const head = await w.built('a line of the change\n'.repeat(10_000));
  const result = await runReview(w.env(), w.review(head));
  assert.equal(result.verdict?.pass, false, w.lines.join(''));
  assert.match(result.verdict!.summary, /too big/);
  w.said();
});

test('a merge that ends in a conflict keeps that result', async (t) => {
  const w = world(t);
  const head = await w.built();
  pushCommit(w.remote.remote, { 'src/mine.txt': 'theirs\n' }, 'Someone else');
  const result = await runMerge(w.env(), w.merge(head));
  assert.equal(result.outcome, 'conflict', w.lines.join(''));
  w.said();
});

for (const blocked of [false, true]) {
  test(`a build whose engineer throws gives that error${blocked ? ' when clearing away fails too' : ', and its worktree and branch are gone'}`, async (t) => {
    const w = world(t);
    const broke = new Error('the provider broke off');
    const adapter = engineer({}, (dir) => { if (blocked) block(dir); throw broke; });
    await assert.rejects(runBuild(w.env(adapter), w.build), (e) => e === broke);
    if (blocked) return w.said();
    const repo = w.home.repoDir(w.project);
    assert.equal(existsSync(w.home.worktreeDir(w.project, 'N-1', 1)), false, w.lines.join(''));
    assert.equal(sh(repo, 'branch', '--list', attempt.branch), '', w.lines.join(''));
    assert.notEqual(sh(repo, 'for-each-ref', 'refs/attempts/N-1'), '', 'the commit is kept');
  });
}

test('a build whose engineer throws keeps what was not committed', async (t) => {
  const w = world(t);
  const broke = new Error('the provider broke off');
  const adapter = engineer({}, (dir) => { write(dir, 'src/half.txt', 'half done\n'); throw broke; });
  await assert.rejects(runBuild(w.env(adapter), w.build), (e) => e === broke);
  const repo = w.home.repoDir(w.project);
  const kept = sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/attempts/N-1');
  assert.equal(sh(repo, 'show', `${kept}:src/half.txt`), 'half done', w.lines.join(''));
  assert.equal(existsSync(w.home.worktreeDir(w.project, 'N-1', 1)), false, w.lines.join(''));
});
