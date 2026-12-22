// The batch job tests only a commit of the remote's main line, never one that exists only in the runner's clone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { ensureClone, RunnerHome } from '../runner/git.ts';
import type { ProjectRef } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { runBatchJob } from '../runner/batch.ts';
import type { BatchPayload, CheckSpec } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const SENTENCE = 'The commit to test is not on the project\'s repository, so the tests were not run.';

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-batch-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const ctl = new AbortController();
  const home = new RunnerHome(root);
  const env: JobEnv = { home, adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: ctl.signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const ref: ProjectRef = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (sha: string, checks: CheckSpec[], timeout_s = 20): BatchPayload => ({
    kind: 'batch', batch_id: 'b1', project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, sha, checks, timeout_s,
  });
  const leftovers = () => { const dir = join(root, 'worktrees', 'N'); return existsSync(dir) ? readdirSync(dir) : []; };
  return { remote, env, home, ref, payload, leftovers, root };
}

const ok: CheckSpec[] = [{ cmd: 'test -f README.md', expect: 'exit0' }];

test('the remote tip and an older main-line commit are run as before', async (t) => {
  const s = setup(t);
  const tip = pushCommit(s.remote.remote, { 'a.txt': 'a\n' }, 'Second');
  assert.deepEqual(await runBatchJob(s.env, s.payload(tip, ok)), { outcome: 'green' });
  assert.deepEqual(await runBatchJob(s.env, s.payload(s.remote.seed, ok)), { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
});

test('a commit made only in the runner\'s clone is not_run and its checks never run', async (t) => {
  const s = setup(t);
  const repo = await ensureClone(s.home, s.ref);
  const marker = join(s.root, 'marker.txt');
  // The clone has no checkout, so the commit is built on top of the remote tip without a work tree.
  const tree = sh(repo, 'rev-parse', 'refs/remotes/origin/main^{tree}');
  const local = sh(repo, 'commit-tree', tree, '-p', 'refs/remotes/origin/main', '-m', 'Local only');
  const res = await runBatchJob(s.env, s.payload(local, [{ cmd: `touch ${marker}`, expect: 'exit0' }]));
  assert.deepEqual(res, { outcome: 'not_run', detail: SENTENCE });
  assert.equal(existsSync(marker), false);
  assert.deepEqual(s.leftovers(), []);
});

test('a commit on another branch of the remote but not on main is not_run', async (t) => {
  const s = setup(t);
  const work = tempDir('vibmngr-work-');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  sh(work, 'clone', '-q', s.remote.remote, '.');
  writeFileSync(join(work, 'side.txt'), 's\n');
  sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'Side');
  sh(work, 'push', '-q', 'origin', 'HEAD:refs/heads/side');
  const side = sh(work, 'rev-parse', 'HEAD');
  assert.notEqual(side, remoteMain(s.remote.remote));
  assert.deepEqual(await runBatchJob(s.env, s.payload(side, ok)), { outcome: 'not_run', detail: SENTENCE });
  assert.deepEqual(s.leftovers(), []);
});

test('a main line that moved after the clone was made is still found and run', async (t) => {
  const s = setup(t);
  assert.deepEqual(await runBatchJob(s.env, s.payload(s.remote.seed, ok)), { outcome: 'green' });
  const moved = pushCommit(s.remote.remote, { 'moved.txt': 'm\n' }, 'Moved');
  assert.deepEqual(await runBatchJob(s.env, s.payload(moved, [{ cmd: 'test -e moved.txt', expect: 'exit0' }])), { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
});
