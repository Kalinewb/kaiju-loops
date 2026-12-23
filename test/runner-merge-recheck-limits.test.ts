// The tests run again before a merge follow the project's time limit, and a command that failed is run again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { CheckSpec, JobResult, MergePayload } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { makeRemote, pushCommit, remoteMain, sh, tempDir } from './helpers/git.ts';
import { unsandboxed } from './helpers/checks.ts';
import { setup } from './helpers/server.ts';

const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

/** An attempt with newer work beside it in the same folder, so that the merge runs the tests again. */
async function world(t: test.TestContext) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  mkdirSync(dirname(join(wt.dir, 'src/mine.txt')), { recursive: true });
  writeFileSync(join(wt.dir, 'src/mine.txt'), 'mine\n');
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'the attempt');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const theirs = pushCommit(remote.remote, { 'src/theirs.txt': 'theirs\n' }, 'newer work');
  const merge = async (checks: CheckSpec[], more: Partial<MergePayload> = {}) => {
    let log = '';
    const result = await mergeAttempt(home, {
      kind: 'merge', head_sha: head, project_stage: 'development', project: { ...project, name: 'Notch' },
      task: { id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false }, attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' }, ...more,
    }, (text) => { log += text; }, unsandboxed);
    return { result, log };
  };
  /** A file outside the worktree, where a command can count its runs: putting the files back does not reach it. */
  const counter = join(root, 'runs');
  const runs = () => readFileSync(counter, 'utf8').trim().split('\n');
  /** A command that writes down each run and passes from run number `from` on. */
  const passesFrom = (from: number) => exit0(`echo run >> '${counter}'; test "$(wc -l < '${counter}')" -ge ${from}`);
  return { remote: remote.remote, theirs, merge, counter, runs, passesFrom };
}

test('a command that runs past the limit of the job ends the merge with an error and pushes nothing', async (t) => {
  const w = await world(t);
  const started = Date.now();
  const { result } = await w.merge([exit0('sleep 30')], { timeout_s: 1 });
  assert.ok(Date.now() - started < 15_000, 'it was stopped at the limit');
  assert.equal(result.outcome, 'error');
  assert.match(result.detail!, /ran longer than 1 seconds/);
  assert.equal(remoteMain(w.remote), w.theirs, 'nothing was pushed');
});

test('a job queued without a limit still merges', async (t) => {
  const w = await world(t);
  const { result, log } = await w.merge([exit0('true')]);
  assert.equal(result.outcome, 'merged', log);
  assert.equal(remoteMain(w.remote), result.sha);
});

test('a command that fails by chance is run again, is merged, and the log says so', async (t) => {
  for (const from of [2, 3]) {
    const w = await world(t);
    const { result, log } = await w.merge([w.passesFrom(from)]);
    assert.equal(result.outcome, 'merged', log);
    assert.equal(w.runs().length, from);
    assert.match(log, new RegExp(`failed at first and passed when it was run again \\(run ${from} of 3\\)`));
    assert.equal(remoteMain(w.remote), result.sha);
  }
});

test('a command that always fails runs three times and pushes nothing', async (t) => {
  const w = await world(t);
  const { result, log } = await w.merge([w.passesFrom(100)]);
  assert.equal(result.outcome, 'conflict', log);
  assert.equal(w.runs().length, 3);
  assert.equal(remoteMain(w.remote), w.theirs, 'nothing was pushed');
});

test('each new run judges the commit under test, and a commit a run made is not pushed', async (t) => {
  const w = await world(t);
  const check = exit0(`git rev-parse HEAD >> '${w.counter}'; test "$(wc -l < '${w.counter}')" -ge 2 && exit 0; echo junk > junk.txt; git add junk.txt; git commit -qm junk; exit 1`);
  const { result, log } = await w.merge([check]);
  assert.equal(result.outcome, 'merged', log);
  const [first, second, ...rest] = w.runs();
  assert.deepEqual(rest, []);
  assert.equal(second, first);
  assert.equal(result.sha, first);
  assert.equal(remoteMain(w.remote), first);
});

test('a command the system stopped is not run again', async (t) => {
  const w = await world(t);
  const { result } = await w.merge([exit0(`echo run >> '${w.counter}'; exit 137`)]);
  assert.equal(result.outcome, 'error');
  assert.equal(w.runs().length, 1);
  assert.equal(remoteMain(w.remote), w.theirs, 'nothing was pushed');
});

test('a merge job carries the time limit of its project, or the usual one', async (t) => {
  for (const [set, want] of [[1200, 1200], [null, 600]] as const) {
    const s = setup(); t.after(s.close);
    await s.login();
    const ctx = makeCtx(s.db, clock());
    const m = joinMachine(s.db);
    seedProject(s.db, m.machine_id, { projectStage: 'prototype' });
    s.db.prepare("UPDATE projects SET approvals='[]'").run();
    if (set !== null) assert.equal((await s.call('PATCH', '/api/projects/p1/checks', { timeout_s: set })).status, 200);
    const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
    const finish = (result: JobResult) => finishWork(ctx, m.machine_id, claim().id, { result });
    finish({ outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['README.md'] });
    finish({ outcome: 'passed' });
    const job = claim().payload as MergePayload;
    assert.equal(job.kind, 'merge');
    assert.equal(job.timeout_s, want);
  }
});
