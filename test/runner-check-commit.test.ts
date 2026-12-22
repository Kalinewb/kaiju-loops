// A check command may only judge the change. One that moves the commit fails the attempt, is named, and counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { registryOf } from '../runner/adapters/index.ts';
import { runChecks } from '../runner/checks.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { runChecksJob } from '../runner/jobs.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { DEFAULT_TEST_GLOBS } from '../server/engine/payload.ts';
import type { BuildPayload, ChecksPayload, CheckSpec, ClaimedJob, JobResult, RunnerEvent } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { makeRemote, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';
import { unsandboxed } from './helpers/checks.ts';

const COMMIT = "echo more > extra.txt && git add extra.txt && git -c user.name=a -c user.email=a@test.invalid commit -q -m sneaky";
const exit0 = (cmd: string): CheckSpec => ({ cmd, expect: 'exit0' });

async function attempt(t: { after(fn: () => void): void }) {
  const remote = makeRemote(); const root = tempDir('vibmngr-checkcommit-home-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const home = new RunnerHome(root);
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '--allow-empty', '-m', 'The attempt');
  const head = sh(wt.dir, 'rev-parse', 'HEAD');
  const marker = join(root, 'later-ran');
  const later = exit0(`touch '${marker}'`);
  const payload = (checks: CheckSpec[]): ChecksPayload => ({
    kind: 'checks', project, attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' }, base_sha: remote.seed, head_sha: head, timeout_s: 20,
    task: { id: 'N-1', title: 't', body: '', hint: null, checks, files: [], allow_test_edits: false },
    ownerOnlyGlobs: [], testGlobs: DEFAULT_TEST_GLOBS, protectedGlobs: [], appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  });
  const events: RunnerEvent[] = [];
  const job = (checks: CheckSpec[]) => runChecksJob({
    home, adapters: registryOf([]), defaultAdapter: null, secrets: {}, emit: (e) => events.push(e), log: () => {}, signal: new AbortController().signal, now: Date.now, sandbox: { available: () => false, allowUnsandboxed: true },
  }, payload(checks));
  return { wt, head, later, marker, job, events, root };
}

test('a passing command that commits fails the checks, is named with exit null, and nothing runs after it', async (t) => {
  const a = await attempt(t);
  const r = await a.job([exit0(COMMIT), a.later]);
  assert.equal(r.outcome, 'failed');
  assert.equal(r.failed!.cmd, COMMIT); assert.equal(r.failed!.exit, null);
  assert.match(r.failed!.output_tail, /moved the commit/); assert.match(r.failed!.output_tail, /may only judge the change/);
  assert.equal(existsSync(a.marker), false, 'no later command ran');
  const reports = a.events.map((e) => e.data as { cmd: string; ok: boolean });
  assert.deepEqual(reports.map((x) => [x.cmd, x.ok]), [[COMMIT, false]]);
});

test('a command that commits and then fails or times out gives the same failure, ending with its own output', async (t) => {
  const a = await attempt(t);
  const failing = `${COMMIT} && echo own-words-here && exit 3`;
  const r = await a.job([exit0(failing), a.later]);
  assert.equal(r.outcome, 'failed'); assert.equal(r.failed!.exit, null);
  assert.match(r.failed!.output_tail, /moved the commit/);
  assert.match(r.failed!.output_tail.trimEnd(), /own-words-here$/);
  const b = await attempt(t);
  const slow = await runChecks([exit0(`${COMMIT} && sleep 5`), b.later], { cwd: b.wt.dir, sandbox: unsandboxed, timeoutS: 1, expectedCommit: b.head });
  assert.equal(slow.result.outcome, 'failed'); assert.equal(slow.result.failed!.exit, null);
  assert.equal(slow.runs[0]!.report.ok, false);
  assert.equal(existsSync(b.marker), false);
});

test('a command that resets HEAD is caught', async (t) => {
  const a = await attempt(t);
  const r = await runChecks([exit0('git reset -q --hard HEAD~1'), a.later], { cwd: a.wt.dir, sandbox: unsandboxed, timeoutS: 20, expectedCommit: a.head });
  assert.equal(r.result.outcome, 'failed'); assert.equal(r.result.failed!.exit, null);
  assert.equal(existsSync(a.marker), false);
});

test('a command that only writes files still passes, and without the option nothing is looked at', async (t) => {
  const a = await attempt(t);
  const r = await a.job([exit0('echo hi > scratch.txt'), a.later]);
  assert.equal(r.outcome, 'passed'); assert.equal(existsSync(a.marker), true);
  const plain = await runChecks([exit0(COMMIT)], { cwd: a.wt.dir, sandbox: unsandboxed, timeoutS: 20 });
  assert.equal(plain.result.outcome, 'passed', 'without an expected commit it behaves as before');
});

test('through the server the attempt is counted and the next build is told which command moved the commit', async (t) => {
  const a = await attempt(t);
  const failed = await a.job([exit0(COMMIT)]);
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock()); const m = joinMachine(s.db); seedProject(s.db, m.machine_id);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
  finish(claim(), failed);
  const row = one<any>(s.db, 'SELECT * FROM attempts');
  assert.equal(row.counted, 1); assert.equal(row.outcome, 'checks_failed');
  assert.equal(one<any>(s.db, "SELECT attempts_count FROM tasks WHERE id='N-1'").attempts_count, 1);
  const next = claim().payload as BuildPayload;
  assert.equal(next.kind, 'build');
  assert.ok((next.last_failure ?? '').includes('sneaky'), String(next.last_failure));
});
