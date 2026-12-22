// A job that cannot make its checkout is never a red main line: the batch job answers "not run", runs no check and leaves nothing behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { RunnerHome } from '../runner/git.ts';
import type { ProjectRef } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { runBatchJob } from '../runner/batch.ts';
import type { BatchPayload, CheckSpec } from '../shared/runner-api.ts';
import { makeRemote, tempDir } from './helpers/git.ts';

const SENTENCE = 'The files of that commit could not be put in place on this machine, so the tests were not run.';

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
  return {
    remote, env, home, ref, payload, leftovers, root,
  };
}

const ok: CheckSpec[] = [{ cmd: 'test -f README.md', expect: 'exit0' }];

function assertPlain(detail: string | undefined) {
  assert.ok(detail);
  assert.doesNotMatch(detail, /[\\/]|\b[0-9a-f]{7,}\b|\bgit\b|fatal|vibmngr/i);
}

test('a plain file where the worktrees folder goes is not_run, runs no check and leaves no checkout', async (t) => {
  const s = setup(t);
  const marker = join(s.root, 'marker.txt');
  writeFileSync(join(s.root, 'worktrees'), 'x');
  const res = await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: `touch ${marker}`, expect: 'exit0' }]));
  assert.deepEqual(res, { outcome: 'not_run', detail: SENTENCE });
  assertPlain(res.outcome === 'not_run' ? res.detail : undefined);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(s.leftovers(), []);
});

test('once the file is removed the same job on the same home goes green, so the failure left nothing behind', async (t) => {
  const s = setup(t);
  const blocker = join(s.root, 'worktrees');
  writeFileSync(blocker, 'x');
  const first = await runBatchJob(s.env, s.payload(s.remote.seed, ok));
  assert.deepEqual(first, { outcome: 'not_run', detail: SENTENCE });
  rmSync(blocker, { force: true });
  assert.deepEqual(await runBatchJob(s.env, s.payload(s.remote.seed, ok)), { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
});
