// The bisect job: find the task that broke the main line, take its change out, report. Real temporary repositories with a
// bare remote; nothing else is faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import { RunnerHome } from '../runner/git.ts';
import type { JobEnv } from '../runner/jobs.ts';
import { runBisectJob } from '../runner/bisect-job.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BisectPayload, CheckSpec } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, remoteMain, tempDir } from './helpers/git.ts';

const CHECK: CheckSpec[] = [{ cmd: 'grep -qx ok v', expect: 'exit0' }];

function setup(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-bisect-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const ctl = new AbortController();
  const env: JobEnv = { home: new RunnerHome(root), adapters: registryOf([fakeAdapter]), defaultAdapter: 'fake', secrets: {}, emit: () => {}, log: () => {}, signal: ctl.signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true } };
  const project = (repo_url: string = remote.remote) => ({ id: 'p1', key: 'N', name: 'Project', repo_url, main_branch: 'main' });
  /** green (v is ok), then T-1 (adds a file), then T-2 (breaks v). */
  const line = () => {
    const green = pushCommit(remote.remote, { v: 'ok\n' }, 'Green');
    const c1 = pushCommit(remote.remote, { 'a.txt': 'a\n' }, 'T-1');
    const c2 = pushCommit(remote.remote, { v: 'bad\n' }, 'T-2');
    return { green, c1, c2 };
  };
  const payload = (l: { green: string; c1: string; c2: string }, over: Partial<BisectPayload> = {}): BisectPayload => ({
    kind: 'bisect', project: project(), green: l.green, red: l.c2,
    merged: [{ task_id: 'T-1', from: l.green, sha: l.c1 }, { task_id: 'T-2', from: l.c1, sha: l.c2 }],
    checks: CHECK, timeout_s: 20, ...over,
  });
  const leftovers = () => { const dir = join(root, 'worktrees', 'N'); return existsSync(dir) ? readdirSync(dir) : []; };
  return { remote, env, ctl, project, line, payload, leftovers };
}

test('the second task breaks the suite: it is the culprit, its change is reverted on the remote main', async (t) => {
  const s = setup(t);
  const l = s.line();
  const res = await runBisectJob(s.env, s.payload(l));
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.equal(res.culprit, 'T-2');
  assert.equal(res.revert_sha, remoteMain(s.remote.remote));
  assert.notEqual(res.revert_sha, l.c2);
  assert.equal(res.outcomes.at(-1)?.code, 'reverted');
  assert.equal(res.failed?.cmd, 'grep -qx ok v');
  for (const o of res.outcomes) assert.deepEqual(Object.keys(o).sort(), ['code', 'tech']);
  assert.deepEqual(s.leftovers(), []);
  assert.equal(parseResult('bisect', res).ok, true);
});

test('a main line moved by hand is not bisected and the remote main is unchanged', async (t) => {
  const s = setup(t);
  const l = s.line();
  const hand = pushCommit(s.remote.remote, { 'x.txt': 'x\n' }, 'By hand');
  const before = remoteMain(s.remote.remote);
  assert.equal(before, hand);
  const res = await runBisectJob(s.env, s.payload(l, { red: hand }));
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.equal(res.culprit, null);
  assert.equal(res.revert_sha, null);
  assert.equal(res.outcomes.at(-1)?.code, 'moved_by_hand');
  assert.equal(remoteMain(s.remote.remote), before);
  assert.deepEqual(s.leftovers(), []);
});

test('an unreachable remote is not_run, never a blamed task', async (t) => {
  const s = setup(t);
  const l = s.line();
  const res = await runBisectJob(s.env, { ...s.payload(l), project: s.project(join(s.remote.root, 'nowhere.git')) });
  assert.equal(res.outcome, 'not_run');
  assert.deepEqual(s.leftovers(), []);
});

test('no checks, and a commit that is not a commit id, are not_run', async (t) => {
  const s = setup(t);
  const l = s.line();
  const before = remoteMain(s.remote.remote);
  assert.equal((await runBisectJob(s.env, s.payload(l, { checks: [] }))).outcome, 'not_run');
  assert.equal((await runBisectJob(s.env, s.payload(l, { red: '--upload-pack=x' }))).outcome, 'not_run');
  assert.equal(remoteMain(s.remote.remote), before);
});

test('a stopped job pushes nothing', async (t) => {
  const s = setup(t);
  const l = s.line();
  const before = remoteMain(s.remote.remote);
  s.ctl.abort();
  const res = await runBisectJob(s.env, s.payload(l));
  assert.notEqual(res.outcome === 'done' ? res.revert_sha : null, remoteMain(s.remote.remote));
  assert.equal(remoteMain(s.remote.remote), before);
  assert.deepEqual(s.leftovers(), []);
});

test('a stop during the run ends as could_not_run and pushes nothing', async (t) => {
  const s = setup(t);
  const l = s.line();
  const before = remoteMain(s.remote.remote);
  setTimeout(() => s.ctl.abort(), 500);
  const res = await runBisectJob(s.env, s.payload(l, { checks: [{ cmd: 'sleep 30', expect: 'exit0' }] }));
  assert.equal(res.outcome, 'done');
  if (res.outcome !== 'done') return;
  assert.equal(res.culprit, null);
  assert.equal(res.revert_sha, null);
  assert.equal(res.outcomes.at(-1)?.code, 'could_not_run');
  assert.equal(remoteMain(s.remote.remote), before);
  assert.deepEqual(s.leftovers(), []);
});

test('parseResult("bisect") accepts the real shapes and refuses the bad ones', () => {
  const good = { outcome: 'done', culprit: 'T-2', revert_sha: 'a'.repeat(40), suspects: [], outcomes: [{ code: 'culprit_found', tech: 'x' }, { code: 'reverted', tech: 'y' }], failed: { cmd: 'c', exit: 1, output_tail: 'o' } };
  assert.deepEqual(parseResult('bisect', { ...good, extra: 1 }), { ok: true, value: good });
  assert.deepEqual(parseResult('bisect', { outcome: 'done', culprit: null, revert_sha: null, suspects: ['T-1', 'T-2'], outcomes: [{ code: 'several_suspects', tech: 'z' }] }),
    { ok: true, value: { outcome: 'done', culprit: null, revert_sha: null, suspects: ['T-1', 'T-2'], outcomes: [{ code: 'several_suspects', tech: 'z' }] } });
  assert.deepEqual(parseResult('bisect', { outcome: 'not_run', detail: 'No tests.', junk: 1 }), { ok: true, value: { outcome: 'not_run', detail: 'No tests.' } });
  const refuse = (o: unknown) => assert.equal(parseResult('bisect', o).ok, false);
  refuse('done');
  refuse({ ...good, outcome: 'blue' });
  refuse({ ...good, outcomes: [{ code: 5, tech: 'x' }] });
  refuse({ ...good, outcomes: [{ code: 'reverted' }] });
  refuse({ ...good, outcomes: [] });
  refuse({ ...good, outcomes: undefined });
  refuse({ ...good, revert_sha: 'not a sha' });
  refuse({ ...good, revert_sha: undefined });
  refuse({ ...good, culprit: 7 });
  refuse({ ...good, suspects: 'T-1' });
  refuse({ ...good, suspects: Array(5001).fill('T') });
  refuse({ ...good, outcomes: Array(51).fill({ code: 'x', tech: 'y' }) });
  refuse({ ...good, outcomes: [{ code: 'x', tech: 'y'.repeat(4001) }] });
  refuse({ ...good, failed: { cmd: 1, exit: 1, output_tail: '' } });
  refuse({ outcome: 'not_run' });
  refuse({ outcome: 'not_run', detail: 'x'.repeat(4001) });
});
