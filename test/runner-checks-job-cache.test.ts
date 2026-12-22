// The checks job keeps passes and reruns a failed command: the two settings of runChecks are on in a real job.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { ChecksPayload, CheckSpec, RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';

const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

async function attempt(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-jobcache-home-'); const outside = tempDir('vibmngr-jobcache-out-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  sh(wt.dir, 'commit', '-q', '--allow-empty', '-m', 'The attempt');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const events: RunnerEvent[] = [];
  const job = (checks: CheckSpec[]) => runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: (e) => events.push(e), log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, {
    kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' }, base_sha: remote.seed, head_sha: head, timeout_s: 20,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false },
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  } satisfies ChecksPayload);
  const runsOf = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0);
  return { wt, job, events, root, outside, runsOf };
}

test('a check that fails once and then passes passes the job and is reported as flaky', async (t) => {
  const a = await attempt(t);
  const log = join(a.outside, 'runs');
  const r = await a.job([exit0(`echo x >> '${log}'; test "$(wc -l < '${log}')" -ge 2`)]);
  assert.equal(r.outcome, 'passed');
  assert.equal(a.runsOf(log), 2);
  const reports = a.events.map((e) => e.data as { flaky: boolean; cached: boolean; ok: boolean });
  assert.deepEqual(reports.map((x) => [x.ok, x.flaky, x.cached]), [[true, true, false]]);
});

test('the same commit again runs no command and the events say cached; passes live in the runner home, not the worktree', async (t) => {
  const a = await attempt(t);
  const log = join(a.outside, 'runs');
  const checks = [exit0(`echo x >> '${log}'`)];
  assert.equal((await a.job(checks)).outcome, 'passed');
  assert.equal(a.runsOf(log), 1);
  a.events.length = 0;
  assert.equal((await a.job(checks)).outcome, 'passed');
  assert.equal(a.runsOf(log), 1, 'nothing ran again');
  assert.deepEqual(a.events.map((e) => (e.data as { cached: boolean }).cached), [true]);
  const dir = join(a.root, 'cache', 'pass', 'p1');
  assert.ok(existsSync(dir) && readdirSync(dir).length > 0, 'passes are kept under cache/pass/<project id>');
  assert.equal(existsSync(join(a.wt.dir, 'cache')), false, 'nothing is kept inside the worktree');
});

test('a command that always fails fails the job after three runs', async (t) => {
  const a = await attempt(t);
  const log = join(a.outside, 'runs');
  const r = await a.job([exit0(`echo x >> '${log}'; exit 1`)]);
  assert.equal(r.outcome, 'failed');
  assert.equal(a.runsOf(log), 3);
});

test('a command that commits and then fails runs once only and fails with the moved-commit wording', async (t) => {
  const a = await attempt(t);
  const log = join(a.outside, 'runs');
  const r = await a.job([exit0(`echo x >> '${log}'; git commit -q --allow-empty -m own && exit 3`)]);
  assert.equal(r.outcome, 'failed');
  assert.match(r.failed!.output_tail, /moved the commit/);
  assert.equal(a.runsOf(log), 1);
});
