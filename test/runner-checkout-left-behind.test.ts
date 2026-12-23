// Tests and package tools can leave read-only folders, which stop a plain removal. The throwaway checkouts of a batch, a
// role that reads and a search for a breaking change must still go, and the answer that was worked out must come out.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { runBatchJob } from '../runner/batch.ts';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { MergedTask } from '../runner/bisect.ts';
import { RunnerHome, ensureClone, openFolders } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { buildReadPrompt, READ_SCHEMA } from '../server/engine/roles/setup.ts';
import type { BatchPayload, ReadPayload, RoleJobResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const skip = process.platform === 'win32' ? 'Windows has no folder rights of this kind'
  : process.getuid?.() === 0 ? 'root removes from a read-only folder, so nothing would be tested' : false;

/** A shell command that leaves a read-only folder with a file in it. */
const LEAVE = 'mkdir -p kept/in && echo x > kept/in/f && chmod a-w kept/in kept';

/** The same from inside a test, in `dir`. */
function leave(dir: string) {
  mkdirSync(join(dir, 'kept'));
  writeFileSync(join(dir, 'kept', 'f'), 'x\n');
  chmodSync(join(dir, 'kept'), 0o555);
}

/** A temporary folder that is removed after the test, whatever rights were taken from what is in it. */
function scratch(t: TestContext, prefix: string) {
  const dir = tempDir(prefix);
  t.after(() => { openFolders(dir); rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function world(t: TestContext, adapter: ProviderAdapter = fakeAdapter) {
  const remote = makeRemote();
  t.after(() => remote.close());
  const root = scratch(t, 'vibmngr-checkout-home-');
  const lines: string[] = [];
  const env: JobEnv = {
    home: new RunnerHome(root), adapters: registryOf([adapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: (text) => { lines.push(text); },
    signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  };
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const batch = (cmd: string): BatchPayload => ({ kind: 'batch', batch_id: 'b1', project, sha: remote.seed, checks: [{ cmd, expect: 'exit0' }], timeout_s: 20 });
  const read: ReadPayload = {
    kind: 'role', role_name: 'read', person_id: null, provider_id: 'pr1', project,
    prompt: buildReadPrompt({ name: 'Project' }), schema: READ_SCHEMA, role: { provider_kind: 'fake', model: 'fake-standard', tier: 'standard', effort: 'medium' },
    max_seconds: 30, max_usd: null,
  };
  const trees = join(root, 'worktrees', 'N');
  const leftovers = () => (existsSync(trees) ? readdirSync(trees) : []);
  const clone = join(root, 'repos', 'N');
  const checkouts = () => sh(clone, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
  const stays = () => lines.filter((l) => l.includes('could not be removed'));
  return { remote, env, root, lines, batch, read, leftovers, checkouts, stays };
}

/** The fake adapter, after it has left a read-only folder in its checkout and done `also`. */
const leaving = (seen: string[], also: (cwd: string) => void = () => {}): ProviderAdapter => ({
  ...fakeAdapter, run: (r) => { seen.push(r.cwd); leave(r.cwd); also(r.cwd); return fakeAdapter.run(r); },
});

test('a batch that leaves a read-only folder keeps its answer, green or red, and its checkout is gone', { skip }, async (t) => {
  const s = world(t);
  assert.deepEqual(await runBatchJob(s.env, s.batch(LEAVE)), { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
  assert.equal(s.checkouts().length, 1);
  const red = `${LEAVE} && exit 3`;
  assert.deepEqual(await runBatchJob(s.env, s.batch(red)), { outcome: 'red', failures: [{ cmd: red, expect: 'exit0', exit: 3 }] });
  assert.deepEqual(s.leftovers(), []);
  assert.equal(s.checkouts().length, 1);
  assert.deepEqual(s.stays(), []);
});

test('a read job that leaves a read-only folder keeps its answer, and its checkout is gone', { skip }, async (t) => {
  const seen: string[] = [];
  const s = world(t, leaving(seen));
  assert.equal(((await runJob(s.env, s.read)) as RoleJobResult).outcome, 'ok');
  assert.equal(seen.length, 1);
  assert.equal(existsSync(seen[0]!), false);
  assert.equal(s.checkouts().length, 1);
});

test('when the adapter throws after leaving a read-only folder, its error comes out and the checkout is gone', { skip }, async (t) => {
  const seen: string[] = [];
  const s = world(t, leaving(seen, () => { throw new Error('adapter broke'); }));
  await assert.rejects(runJob(s.env, s.read), /adapter broke/);
  assert.equal(seen.length, 1);
  assert.equal(existsSync(seen[0]!), false);
  assert.equal(s.checkouts().length, 1);
});

test('a search whose tests leave a read-only folder on every run still finds and reverts the change, and leaves nothing', { skip }, async (t) => {
  const s = world(t);
  const work = scratch(t, 'vibmngr-checkout-work-');
  const green = pushCommit(s.remote.remote, { v: 'ok\n' }, 'base');
  const repo = await ensureClone(s.env.home, { id: 'p1', key: 'N', repo_url: s.remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [];
  for (const [taskId, files] of [['L-1', { a: 'one\n' }], ['L-2', { v: 'broken\n' }], ['L-3', { b: 'three\n' }]] as [string, Record<string, string>][]) {
    const from = remoteMain(s.remote.remote);
    merged.push({ taskId, from, sha: pushCommit(s.remote.remote, files, `${taskId} work`) });
  }
  let runs = 0;
  const r = await bisectAndRevert({
    repo, mainBranch: 'main', green, red: merged.at(-1)!.sha, merged, workDir: work, log: s.env.log,
    suite: async (dir) => {
      runs++;
      leave(dir);
      return readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? { outcome: 'passed' as const } : { outcome: 'failed' as const, failed: { cmd: 'grep -qx ok v', expect: 'exit0', exit: 1, output_tail: 'v is not ok' } };
    },
  });
  assert.ok(runs > 2);
  assert.equal(r.culprit, 'L-2');
  assert.deepEqual(r.outcomes.map((o) => o.code), ['culprit_found', 'reverted']);
  assert.equal(sh(s.remote.remote, 'show', 'refs/heads/main:v'), 'ok');
  assert.deepEqual(readdirSync(work), []);
  assert.equal(s.checkouts().length, 1);
});

test('a checkout that cannot be removed at all is named in one log line, and the batch is still green', { skip }, async (t) => {
  const s = world(t);
  assert.deepEqual(await runBatchJob(s.env, s.batch('chmod a-w ..')), { outcome: 'green' });
  const left = s.leftovers();
  assert.equal(left.length, 1);
  assert.equal(s.stays().length, 1);
  assert.ok(s.stays()[0]!.includes(left[0]!), s.stays()[0]);
  assert.equal(s.stays()[0]!.trimEnd().includes('\n'), false);
});

test('a checkout that cannot be removed does not take the place of the job\'s own error', { skip }, async (t) => {
  const s = world(t, leaving([], (cwd) => { chmodSync(join(cwd, '..'), 0o555); throw new Error('adapter broke'); }));
  await assert.rejects(runJob(s.env, s.read), /adapter broke/);
  assert.equal(s.stays().length, 1);
});

test('a link to a read-only folder outside the checkout is not followed', { skip }, async (t) => {
  const s = world(t);
  const outside = scratch(t, 'vibmngr-checkout-outside-');
  const target = join(outside, 'target');
  mkdirSync(target);
  writeFileSync(join(target, 'f'), 'mine\n');
  chmodSync(target, 0o555);
  assert.deepEqual(await runBatchJob(s.env, s.batch(`ln -s '${target}' link && ${LEAVE}`)), { outcome: 'green' });
  assert.deepEqual(s.leftovers(), []);
  assert.equal(statSync(target).mode & 0o777, 0o555);
  assert.equal(readFileSync(join(target, 'f'), 'utf8'), 'mine\n');
});
