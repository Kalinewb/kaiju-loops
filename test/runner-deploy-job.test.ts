// The deploy job (runner/deploy-job.ts): one release step on a machine. Real temporary repositories with a bare remote;
// the suite's verdict is the one the payload carries, and nothing is run for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { runDeployJob } from '../runner/deploy-job.ts';
import type { DeployState } from '../runner/deploy.ts';
import { RunnerHome, ensureClone } from '../runner/git.ts';
import { runJob } from '../runner/jobs.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { DEPLOY_CODES, JOB_KINDS, parseResult } from '../shared/runner-api.ts';
import type { DeployPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';

const NOW = Date.UTC(2026, 11, 21, 9, 0);

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-deploy-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const ctl = new AbortController();
  const logs: string[] = [];
  const env: JobEnv = { home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: (x) => { logs.push(x); }, signal: ctl.signal, now: () => NOW };
  const project = { id: 'p1', key: 'N', name: 'Project', repo_url: remote.remote, main_branch: 'main' };
  const branch = (name: string) => { try { return sh(remote.remote, 'rev-parse', '--verify', `refs/heads/${name}`); } catch { return null; } };
  const payload = (sha: string, over: Partial<DeployPayload> = {}): DeployPayload => ({
    kind: 'deploy', project, sha, config: { every: 0, branches: ['live', 'deploy'] }, state: null, suite: 'passed', ...over,
  });
  return { remote, root, env, ctl, logs, project, branch, payload };
}

test('deploy is a job kind the protocol knows', () => {
  assert.ok(JOB_KINDS.includes('deploy'));
});

test('pull mode with the suite passed moves the configured branches to the commit and says so', async (t) => {
  const s = setup(t);
  const sha = pushCommit(s.remote.remote, { a: 'one\n' }, 'Green');
  const res = await runDeployJob(s.env, s.payload(sha));
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.equal(s.branch('live'), sha);
  assert.equal(s.branch('deploy'), sha);
  assert.ok(['deploy_sent', 'deploy_done'].includes(res.outcomes[0]?.code ?? ''));
  assert.equal(res.outcomes[0]?.code, 'deploy_sent');
  assert.equal((res.state as DeployState).sha, sha);
  for (const o of res.outcomes) assert.ok(o.code && o.tech && o.plain, 'each outcome has a code and both wordings');
  assert.equal(parseResult('deploy', res).ok, true);
});

test('the job kind is run by runJob, and the state it returns is what the next step is given', async (t) => {
  const s = setup(t);
  const first = pushCommit(s.remote.remote, { a: 'one\n' }, 'One');
  const one = await runJob(s.env, s.payload(first));
  assert.equal(one.outcome, 'done');
  if (one.outcome !== 'done' || !('state' in one)) return;
  const second = pushCommit(s.remote.remote, { a: 'two\n' }, 'Two');
  // The server's verdict for the new commit is that it failed: the branches stay where the last release put them.
  const two = await runJob(s.env, s.payload(second, { state: one.state, suite: 'failed' }));
  assert.equal(two.outcome, 'done');
  assert.equal(s.branch('live'), first);
  assert.equal(remoteMain(s.remote.remote), second);
});

test('the suite failed: nothing moves and the outcome is that the tests failed', async (t) => {
  const s = setup(t);
  const sha = pushCommit(s.remote.remote, { a: 'one\n' }, 'Red');
  const res = await runDeployJob(s.env, s.payload(sha, { suite: 'failed' }));
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.deepEqual(res.outcomes.map((o) => o.code), ['deploy_tests_failed']);
  assert.equal(s.branch('live'), null);
  assert.equal(s.branch('deploy'), null);
  assert.equal((res.state as DeployState).held, sha);
  assert.equal(parseResult('deploy', res).ok, true);
});

test('the suite could not run: nothing moves and nobody is blamed', async (t) => {
  const s = setup(t);
  const sha = pushCommit(s.remote.remote, { a: 'one\n' }, 'Unknown');
  const res = await runDeployJob(s.env, s.payload(sha, { suite: 'could_not_run' }));
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.deepEqual(res.outcomes.map((o) => o.code), ['deploy_tests_not_run']);
  assert.equal(s.branch('live'), null);
  assert.equal((res.state as DeployState).held, null);
});

test('settings the step refuses come back as bad settings, and nothing moves', async (t) => {
  const s = setup(t);
  const sha = pushCommit(s.remote.remote, { a: 'one\n' }, 'Green');
  const res = await runDeployJob(s.env, s.payload(sha, { config: { ssh: 'root@host.invalid', ctid: 'nope' } }));
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.deepEqual(res.outcomes.map((o) => o.code), ['deploy_bad_settings']);
  assert.equal(s.branch('deploy'), null);
  assert.equal(parseResult('deploy', res).ok, true);
});

test('a commit that is not a valid id is not run, and nothing is cloned', async (t) => {
  const s = setup(t);
  for (const sha of ['', 'main', '--upload-pack=x', 'abc123', 'g'.repeat(40)]) {
    const res = await runDeployJob(s.env, s.payload(sha));
    assert.equal(res.outcome, 'not_run', `"${sha}"`);
    if (res.outcome === 'not_run') assert.match(res.detail, /not a valid commit/);
  }
  assert.equal(existsSync(join(s.root, 'repos')), false);
  assert.equal(s.branch('deploy'), null);
});

test('a job stopped before it began is not run', async (t) => {
  const s = setup(t);
  const sha = pushCommit(s.remote.remote, { a: 'one\n' }, 'Green');
  s.ctl.abort();
  const res = await runDeployJob(s.env, s.payload(sha));
  assert.deepEqual(res, { outcome: 'not_run', detail: 'The job was stopped before it began.' });
  assert.equal(s.branch('deploy'), null);
});

test('a repository that cannot be reached is not run, with the message cut to 4000 characters', async (t) => {
  const s = setup(t);
  const missing = join(s.root, 'nothing-here.git');
  const res = await runDeployJob(s.env, s.payload('a'.repeat(40), { project: { ...s.project, repo_url: missing } }));
  assert.equal(res.outcome, 'not_run');
  if (res.outcome === 'not_run') assert.ok(res.detail.length > 0 && res.detail.length <= 4000);
});

test('the step\'s push holds the repository\'s turn: another job\'s fetch on the clone waits until it is over', async (t) => {
  const s = setup(t);
  const sha = pushCommit(s.remote.remote, { a: 'one\n' }, 'Green');
  await ensureClone(s.env.home, s.project);
  const started = join(s.root, 'started'), release = join(s.root, 'release');
  writeFileSync(join(s.remote.remote, 'hooks', 'pre-receive'),
    `#!/bin/sh\n: > '${started}'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\nexit 0\n`, { mode: 0o755 });
  const job = runDeployJob(s.env, s.payload(sha));
  try {
    const end = Date.now() + 10000;
    while (!existsSync(started)) { if (Date.now() > end) assert.fail('the push never reached the remote'); await sleep(20); }
    const fetch = ensureClone(s.env.home, s.project);
    const state = await Promise.race([fetch.then(() => 'settled', () => 'settled'), sleep(300).then(() => 'pending')]);
    assert.equal(state, 'pending', 'the fetch finished while the push was in flight: the push did not take the repository\'s turn');
    writeFileSync(release, '');
    await fetch;
  } finally { writeFileSync(release, ''); }
  const res = await job;
  assert.equal(res.outcome, 'done');
  assert.equal(s.branch('deploy'), sha);
});

test('parseResult: a deploy result is accepted when well formed and refused otherwise', () => {
  const outcome = { code: 'deploy_sent', tech: 'abc pushed', plain: 'The newest version was sent on.' };
  assert.equal(parseResult('deploy', { outcome: 'done', state: { sha: 'a' }, outcomes: [outcome] }).ok, true);
  assert.equal(parseResult('deploy', { outcome: 'done', state: null, outcomes: [] }).ok, true);
  assert.equal(parseResult('deploy', { outcome: 'not_run', detail: 'The job was stopped before it began.' }).ok, true);
  const refused = [
    { outcome: 'maybe' },
    { outcome: 'not_run' },
    { outcome: 'done', state: null, outcomes: 'deploy_sent' },
    { outcome: 'done', state: null },
    { outcome: 'done', state: null, outcomes: [{ ...outcome, code: 'deploy_exploded' }] },
    { outcome: 'done', state: null, outcomes: [{ code: 'deploy_sent', tech: 'x' }] },
  ];
  for (const r of refused) assert.equal(parseResult('deploy', r).ok, false, JSON.stringify(r));
  for (const code of DEPLOY_CODES) assert.equal(parseResult('deploy', { outcome: 'done', state: null, outcomes: [{ code, tech: 't', plain: 'p' }] }).ok, true, code);
  assert.equal(DEPLOY_CODES.length, 18);
});
