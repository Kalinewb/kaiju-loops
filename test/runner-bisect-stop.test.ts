// A stop never pushes: a bisect that is stopped after its last suite run takes nothing out of the main line.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { MergedTask } from '../runner/bisect.ts';
import { runBisectJob } from '../runner/bisect-job.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import type { ChecksResult } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, tempDir } from './helpers/git.ts';

const PASSED: ChecksResult = { outcome: 'passed' };
const FAILED: ChecksResult = { outcome: 'failed', failed: { cmd: 'grep -qx ok v', exit: 1, output_tail: 'v is not ok' } };

async function world(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const work = tempDir('vibmngr-bisect-stop-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'base');
  const home = new RunnerHome(root);
  const repo = await ensureClone(home, { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' });
  const merged: MergedTask[] = [];
  const merge = (taskId: string, files: Record<string, string>) => {
    const from = remoteMain(remote.remote);
    const sha = pushCommit(remote.remote, files, `${taskId} work`);
    merged.push({ taskId, from, sha });
    return sha;
  };
  merge('L-1', { a: 'one\n' }); merge('L-2', { v: 'broken\n' }); merge('L-3', { b: 'three\n' });
  let runs = 0;
  const suite = async (dir: string) => { runs++; return readFileSync(join(dir, 'v'), 'utf8') === 'ok\n' ? PASSED : FAILED; };
  return { remote, home, repo, work, green, merged, suite, runs: () => runs, red: merged.at(-1)!.sha };
}

test('a stop that arrives as the culprit is found ends as could_not_run and pushes nothing', async (t) => {
  const w = await world(t);
  const before = remoteMain(w.remote.remote);
  const ctl = new AbortController();
  const r = await bisectAndRevert({
    repo: w.repo, mainBranch: 'main', green: w.green, red: w.red, merged: w.merged, suite: w.suite, workDir: w.work,
    signal: ctl.signal, log: (text) => { if (text.includes('broke the suite')) ctl.abort(); },
  });
  assert.equal(r.culprit, 'L-2');
  assert.equal(r.revertSha, null);
  assert.equal(r.outcomes.at(-1)?.code, 'could_not_run');
  assert.match(r.outcomes.at(-1)!.tech, /stopped/);
  assert.equal(remoteMain(w.remote.remote), before);
});

test('a signal already aborted runs the suite zero times and leaves the remote alone', async (t) => {
  const w = await world(t);
  const before = remoteMain(w.remote.remote);
  const ctl = new AbortController(); ctl.abort();
  const r = await bisectAndRevert({ repo: w.repo, mainBranch: 'main', green: w.green, red: w.red, merged: w.merged, suite: w.suite, workDir: w.work, signal: ctl.signal });
  assert.equal(w.runs(), 0);
  assert.equal(r.revertSha, null);
  assert.equal(r.outcomes.at(-1)?.code, 'could_not_run');
  assert.equal(remoteMain(w.remote.remote), before);
});

function jobWorld(t: TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-bisect-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const ctl = new AbortController();
  const env = (log: (s: string) => void): JobEnv => ({ home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log, signal: ctl.signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } });
  const green = pushCommit(remote.remote, { v: 'ok\n' }, 'Green');
  const c1 = pushCommit(remote.remote, { 'a.txt': 'a\n' }, 'T-1');
  const c2 = pushCommit(remote.remote, { v: 'bad\n' }, 'T-2');
  const payload = () => ({
    kind: 'bisect' as const, project: { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' }, green, red: c2,
    merged: [{ task_id: 'T-1', from: green, sha: c1 }, { task_id: 'T-2', from: c1, sha: c2 }],
    checks: [{ cmd: 'grep -qx ok v', expect: 'exit0' as const }], timeout_s: 20,
  });
  return { remote, ctl, env, payload, c1, c2 };
}

test('a stop during the job is not_run with a plain detail, and the remote main is unchanged', async (t) => {
  const j = jobWorld(t);
  const before = remoteMain(j.remote.remote);
  const res = await runBisectJob(j.env((text) => { if (text.includes('broke the suite')) j.ctl.abort(); }), j.payload());
  assert.equal(res.outcome, 'not_run');
  if (res.outcome !== 'not_run') return;
  assert.doesNotMatch(res.detail, /[0-9a-f]{7}|T-\d|grep|N-\d/);
  assert.equal(remoteMain(j.remote.remote), before);
});

test('without a stop the culprit is still reverted', async (t) => {
  const j = jobWorld(t);
  const res = await runBisectJob(j.env(() => {}), j.payload());
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.equal(res.culprit, 'T-2');
  assert.equal(res.revert_sha, remoteMain(j.remote.remote));
  assert.equal(res.outcomes.at(-1)?.code, 'reverted');
});
