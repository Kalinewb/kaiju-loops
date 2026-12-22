// The batch job: the whole suite on one main-line commit. Real temporary repositories with a bare remote; nothing else is faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { RunnerHome } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { runBatchJob } from '../runner/batch.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BatchPayload, CheckSpec, RunnerEvent } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, tempDir } from './helpers/git.ts';

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-batch-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const events: RunnerEvent[] = [];
  const ctl = new AbortController();
  const env: JobEnv = { home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: (e) => { events.push(e); }, log: () => {}, signal: ctl.signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const payload = (sha: string, checks: CheckSpec[], timeout_s = 20): BatchPayload => ({
    kind: 'batch', batch_id: 'b1', project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, sha, checks, timeout_s,
  });
  /** Every folder left under the runner's worktrees. */
  const leftovers = () => { const dir = join(root, 'worktrees', 'N'); return existsSync(dir) ? readdirSync(dir) : []; };
  return { remote, env, events, ctl, payload, leftovers, root };
}

test('every command passing is green', async (t) => {
  const s = setup(t);
  const res = await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: 'test -f README.md', expect: 'exit0' }, { cmd: 'echo all good', expect: 'contains:good' }]));
  assert.deepEqual(res, { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
});

test('two failing commands and one passing give red with exactly the two, their expects and exit codes', async (t) => {
  const s = setup(t);
  const res = await runBatchJob(s.env, s.payload(s.remote.seed, [
    { cmd: 'exit 3', expect: 'exit0' }, { cmd: 'test -f README.md', expect: 'exit0' }, { cmd: 'exit 7', expect: 'exit0' },
  ]));
  assert.deepEqual(res, { outcome: 'red', failures: [{ cmd: 'exit 3', expect: 'exit0', exit: 3 }, { cmd: 'exit 7', expect: 'exit0', exit: 7 }] });
  assert.deepEqual(s.leftovers(), []);
});

test('a contains: check that does not find its text is red', async (t) => {
  const s = setup(t);
  const res = await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: 'echo hello', expect: 'contains:goodbye' }]));
  assert.deepEqual(res, { outcome: 'red', failures: [{ cmd: 'echo hello', expect: 'contains:goodbye', exit: 0 }] });
});

test('the commands run on exactly the given commit, not on the tip', async (t) => {
  const s = setup(t);
  const later = pushCommit(s.remote.remote, { 'later.txt': 'x\n' }, 'Later');
  assert.deepEqual(await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: 'test ! -e later.txt', expect: 'exit0' }])), { outcome: 'green' });
  assert.deepEqual(await runBatchJob(s.env, s.payload(later, [{ cmd: 'test -e later.txt', expect: 'exit0' }])), { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
});

test('a commit that is not on the remote is not_run with a plain detail, never red', async (t) => {
  const s = setup(t);
  const res = await runBatchJob(s.env, s.payload('0123456789abcdef0123456789abcdef01234567', [{ cmd: 'exit 1', expect: 'exit0' }]));
  assert.equal(res.outcome, 'not_run');
  assert.match(res.detail ?? '', /not on the project/);
  assert.doesNotMatch(res.detail ?? '', /[\\/]|git |sha/i);
  assert.equal(s.events.length, 0);
  assert.deepEqual(s.leftovers(), []);
});

test('a command that runs too long is not_run, not red, and the checkout is gone', async (t) => {
  const s = setup(t);
  const res = await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: 'exit 1', expect: 'exit0' }, { cmd: 'sleep 30', expect: 'exit0' }], 1));
  assert.equal(res.outcome, 'not_run');
  assert.equal(res.failures, undefined);
  assert.match(res.detail ?? '', /longer than 1 seconds/);
  assert.deepEqual(s.leftovers(), []);
});

test('no checks, a command that cannot start, and a stopped job are not_run', async (t) => {
  const s = setup(t);
  assert.equal((await runBatchJob(s.env, s.payload(s.remote.seed, []))).outcome, 'not_run');
  assert.equal((await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: 'true', expect: 'something odd' }]))).outcome, 'not_run');
  s.ctl.abort();
  assert.equal((await runBatchJob(s.env, s.payload(s.remote.seed, [{ cmd: 'true', expect: 'exit0' }]))).outcome, 'not_run');
  assert.deepEqual(s.leftovers(), []);
});

test('check_run events carry layer full and cached false, one per command, and a repeat is not skipped', async (t) => {
  const s = setup(t);
  const checks = [{ cmd: 'true', expect: 'exit0' }, { cmd: 'exit 2', expect: 'exit0' }];
  await runJob(s.env, s.payload(s.remote.seed, checks));
  await runJob(s.env, s.payload(s.remote.seed, checks));
  const runs = s.events.filter((e) => e.kind === 'check_run');
  assert.equal(runs.length, 4);
  for (const e of runs) { assert.equal(e.kind === 'check_run' && e.data.layer, 'full'); assert.equal(e.kind === 'check_run' && e.data.cached, false); }
  assert.deepEqual(runs.map((e) => e.kind === 'check_run' && e.data.ok), [true, false, true, false]);
});

test('parseResult accepts each good batch shape and refuses the bad ones', () => {
  assert.deepEqual(parseResult('batch', { outcome: 'green', extra: 1 }), { ok: true, value: { outcome: 'green' } });
  assert.deepEqual(parseResult('batch', { outcome: 'not_run', detail: 'No tests.', junk: true }), { ok: true, value: { outcome: 'not_run', detail: 'No tests.' } });
  assert.deepEqual(parseResult('batch', { outcome: 'red', failures: [{ cmd: 'a', expect: 'exit0', exit: 1, x: 1 }, { cmd: 'b', expect: 'contains:z', exit: null }] }),
    { ok: true, value: { outcome: 'red', failures: [{ cmd: 'a', expect: 'exit0', exit: 1 }, { cmd: 'b', expect: 'contains:z', exit: null }] } });
  assert.equal(parseResult('batch', { outcome: 'red' }).ok, false);
  assert.equal(parseResult('batch', { outcome: 'red', failures: [] }).ok, false);
  assert.equal(parseResult('batch', { outcome: 'red', failures: [{ cmd: 'a', exit: 1 }] }).ok, false);
  assert.equal(parseResult('batch', { outcome: 'red', failures: [{ cmd: 'a'.repeat(4001), expect: 'exit0', exit: 1 }] }).ok, false);
  assert.equal(parseResult('batch', { outcome: 'green', detail: 'x'.repeat(4001) }).ok, false);
  assert.equal(parseResult('batch', { outcome: 'blue' }).ok, false);
  assert.equal(parseResult('batch', 'green').ok, false);
});
