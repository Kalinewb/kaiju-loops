// An unreachable repository is never a red main line: the batch job answers "could not be reached" and runs no check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { ensureClone, RunnerHome } from '../runner/git.ts';
import type { ProjectRef } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { runBatchJob } from '../runner/batch.ts';
import type { BatchPayload, CheckSpec } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

const SENTENCE = 'The project\'s repository could not be reached, so the tests were not run.';

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-batch-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const ctl = new AbortController();
  const home = new RunnerHome(root);
  const env: JobEnv = { home, adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: ctl.signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const ref: ProjectRef = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const payload = (sha: string, checks: CheckSpec[], repo_url = remote.remote): BatchPayload => ({
    kind: 'batch', batch_id: 'b1', project: { id: 'p1', key: 'N', name: 'Project', repo_url, main_branch: 'main' }, sha, checks, timeout_s: 20,
  });
  const leftovers = () => { const dir = join(root, 'worktrees', 'N'); return existsSync(dir) ? readdirSync(dir) : []; };
  const gone = `${remote.remote}.away`;
  return {
    remote, env, home, ref, payload, leftovers, root,
    takeAway: () => renameSync(remote.remote, gone),
    bringBack: () => renameSync(gone, remote.remote),
  };
}

const ok: CheckSpec[] = [{ cmd: 'test -f README.md', expect: 'exit0' }];

function assertPlain(detail: string | undefined) {
  assert.ok(detail);
  assert.doesNotMatch(detail, /[\\/]|\b[0-9a-f]{7,}\b|\bgit\b|fatal|vibmngr/i);
}

test('a remote that was deleted after the clone was made is not_run, runs no check and leaves no checkout', async (t) => {
  const s = setup(t);
  const repo = await ensureClone(s.home, s.ref);
  assert.ok(existsSync(repo));
  const marker = join(s.root, 'marker.txt');
  rmSync(s.remote.remote, { recursive: true, force: true });
  const res = await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: `touch ${marker}`, expect: 'exit0' }]));
  assert.deepEqual(res, { outcome: 'not_run', detail: SENTENCE });
  assertPlain(res.outcome === 'not_run' ? res.detail : undefined);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(s.leftovers(), []);
});

test('a fresh runner home with the remote gone is not_run, leaves no half-made clone, and works once the remote is back', async (t) => {
  const s = setup(t);
  const tip = pushCommit(s.remote.remote, { 'a.txt': 'a\n' }, 'Second');
  const marker = join(s.root, 'marker.txt');
  s.takeAway();
  const res = await runBatchJob(s.env, s.payload(tip, [{ cmd: `touch ${marker}`, expect: 'exit0' }]));
  assert.deepEqual(res, { outcome: 'not_run', detail: SENTENCE });
  assert.equal(existsSync(marker), false);
  assert.deepEqual(s.leftovers(), []);
  assert.equal(existsSync(s.home.repoDir(s.ref)), false);
  s.bringBack();
  assert.deepEqual(await runBatchJob(s.env, s.payload(tip, [{ cmd: 'test -f a.txt', expect: 'exit0' }])), { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
});

test('a project with an empty repo_url is not_run and not an exception', async (t) => {
  const s = setup(t);
  const marker = join(s.root, 'marker.txt');
  const res = await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: `touch ${marker}`, expect: 'exit0' }], ''));
  assert.deepEqual(res, { outcome: 'not_run', detail: SENTENCE });
  assert.equal(existsSync(marker), false);
  assert.deepEqual(s.leftovers(), []);
});
