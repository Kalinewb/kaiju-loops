// A merge sends a change back for three reasons: files clash, the checks fail on the combined commit, or the change had
// been taken back out. Only the first is a clash. The other two are recorded as what they are, and the next engineer is
// told which command failed and what it printed.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hideResult } from '../runner/hide-report.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { parseResult } from '../shared/runner-api.ts';
import type { BuildPayload, ClaimedJob, JobResult, MergePayload, MergeResult } from '../shared/runner-api.ts';
import { unsandboxed } from './helpers/checks.ts';
import { joinMachine, clock, makeCtx, one, seedProject } from './helpers/engine.ts';
import type { SeedOptions } from './helpers/engine.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';
import { setup } from './helpers/server.ts';

/** Passes while at most one of the two files is there: each change is fine alone, the two together are not. */
const NOT_BOTH = 'echo both-files-are-there; ! { test -f src/mine.txt && test -f src/theirs.txt; }';

/** Merges an attempt that wrote src/mine.txt after newer work wrote `newer`, with real git. */
async function realMerge(t: TestContext, newer: Record<string, string>): Promise<MergeResult> {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const project = { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(home, project, 'N-1', 1);
  mkdirSync(dirname(join(wt.dir, 'src/mine.txt')), { recursive: true });
  writeFileSync(join(wt.dir, 'src/mine.txt'), 'mine\n');
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'the attempt');
  const payload: MergePayload = {
    kind: 'merge', head_sha: sh(wt.dir, 'rev-parse', 'HEAD'), project_stage: 'development',
    project: { ...project, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [{ cmd: NOT_BOTH, expect: 'exit0' }], files: [], allow_test_edits: false },
    attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  };
  pushCommit(remote.remote, newer, 'newer work');
  return mergeAttempt(home, payload, () => {}, unsandboxed);
}

test('a check that fails only together with newer work says so, with the command and the end of its output', async (t) => {
  const result = await realMerge(t, { 'src/theirs.txt': 'theirs\n' });
  assert.equal(result.outcome, 'conflict');
  assert.equal(result.why, 'checks');
  assert.equal(result.failed?.cmd, NOT_BOTH);
  assert.equal(result.failed?.exit, 1);
  assert.match(result.failed!.output_tail, /both-files-are-there/);
});

test('a real clash carries neither a reason nor a failed command', async (t) => {
  const result = await realMerge(t, { 'src/mine.txt': 'somebody else\n' });
  assert.equal(result.outcome, 'conflict');
  assert.deepEqual(result.files, ['src/mine.txt']);
  assert.equal('why' in result, false);
  assert.equal('failed' in result, false);
});

// ---------- through the server ----------

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['src/mine.txt'] };
const CMD = 'npm test -- src/search';
const CHECKS_DETAIL = `"${CMD}" failed once the change was combined with the newer work on main, so nothing was pushed.`;
const TAKEN_DETAIL = 'This change was already on main and has been taken back out since, so it was not merged.';
const BASE = { outcome: 'conflict' as const, files: ['src/theirs.txt'], base: 'origin/main' };
const CHECKS_FAILED: MergeResult = { ...BASE, detail: CHECKS_DETAIL, why: 'checks', failed: { cmd: CMD, exit: 1, output_tail: 'first line\nexpected 3 results, got 4' } };

const CLASH_TECH = 'Attempt 1 merge conflict in src/theirs.txt against origin/main';
const CLASH_PLAIN = 'Attempt 1 clashed with newer work on the main line. It will be redone on top of that work, on its own.';

/** A task that was built, tested and reviewed, and whose merge ends with `result`. */
function sentBack(t: TestContext, result: unknown, options: SeedOptions = {}) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, options);
  const claim = () => claimWork(ctx, m.machine_id, slots);
  const finish = (job: ClaimedJob, r: unknown) => { c.tick(); return finishWork(ctx, m.machine_id, job.id, { result: r as JobResult }); };
  finish(claim()!, BUILD_OK);
  finish(claim()!, { outcome: 'passed' });
  finish(claim()!, { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } });
  const merge = claim()!;
  assert.equal(merge.payload.kind, 'merge');
  finish(merge, result);
  return {
    db: s.db,
    attempt: () => one<{ outcome: string; counted: number; fail_code: string; fail_tech: string; fail_plain: string }>(s.db, 'SELECT outcome, counted, fail_code, fail_tech, fail_plain FROM attempts WHERE n=1'),
    task: () => ({ ...one<object>(s.db, "SELECT stage, solo, attempts_count FROM tasks WHERE id='N-1'") }),
    /** The next build's account of what went wrong. */
    lastFailure: () => { const job = claim()!; assert.equal(job.payload.kind, 'build'); return (job.payload as BuildPayload).last_failure ?? ''; },
  };
}

test('checks that failed on the combined work end the attempt as a conflict, counted and solo, told as what it was', (t) => {
  const w = sentBack(t, CHECKS_FAILED);
  assert.deepEqual(w.task(), { stage: 'ready', solo: 1, attempts_count: 1 });
  const a = w.attempt();
  assert.deepEqual([a.outcome, a.counted, a.fail_code], ['conflict', 1, 'conflict']);
  assert.ok(a.fail_tech.includes(CMD), a.fail_tech);
  assert.doesNotMatch(a.fail_tech, /merge conflict/);
  assert.equal(a.fail_plain, 'Attempt 1 passed its tests alone, but not together with newer work on the main line. It will be redone on top of that work, on its own.');
});

test('the next engineer is told the command that failed and the end of its output, not that files clashed', (t) => {
  const last = sentBack(t, CHECKS_FAILED).lastFailure();
  assert.ok(last.includes(CMD), last);
  assert.match(last, /Output of the failing command \(end\):\n[\s\S]*expected 3 results, got 4/);
  assert.doesNotMatch(last, /merge conflict/);
});

test('a long output keeps its end, within the usual limit', (t) => {
  const last = sentBack(t, { ...CHECKS_FAILED, failed: { cmd: CMD, exit: 1, output_tail: `${'x'.repeat(10_000)}the very end` } }).lastFailure();
  assert.ok(last.endsWith('the very end'), last.slice(-100));
  assert.ok(last.length <= 4000, String(last.length));
});

test('a change that had been taken back out has its own sentence, for the owner and for the next engineer', (t) => {
  const w = sentBack(t, { ...BASE, detail: TAKEN_DETAIL, why: 'taken_out' });
  assert.deepEqual(w.task(), { stage: 'ready', solo: 1, attempts_count: 1 });
  const a = w.attempt();
  assert.deepEqual([a.outcome, a.counted, a.fail_code], ['conflict', 1, 'conflict']);
  assert.ok(a.fail_tech.includes(TAKEN_DETAIL), a.fail_tech);
  assert.equal(a.fail_plain, 'Attempt 1 made a change that had already been part of the project and was taken back out since, so it was not added again. It will be redone.');
  const last = w.lastFailure();
  assert.ok(last.includes(TAKEN_DETAIL), last);
  assert.doesNotMatch(last, /merge conflict/);
});

test('the technical text reads well without a detail', (t) => {
  assert.equal(sentBack(t, { ...BASE, why: 'checks' }).attempt().fail_tech, 'Attempt 1 failed the checks once combined with newer work against origin/main');
  assert.equal(sentBack(t, { ...BASE, why: 'taken_out' }).attempt().fail_tech, 'Attempt 1 not added again, its change was taken back out against origin/main');
});

test('a result without a reason, or with one the server does not know, reads as a clash, word for word', (t) => {
  for (const extra of [{}, { detail: 'something' }, { why: 'gremlins', detail: 'something' }, { why: 7 }]) {
    const a = sentBack(t, { ...BASE, ...extra }).attempt();
    assert.equal(a.fail_tech, CLASH_TECH, JSON.stringify(extra));
    assert.equal(a.fail_plain, CLASH_PLAIN, JSON.stringify(extra));
  }
});

test('the question after the last try does not quote the reason word', (t) => {
  for (const why of ['checks', 'taken_out'] as const) {
    const w = sentBack(t, { ...BASE, why }, { maxAttempts: 1 });
    const q = one<{ body_tech: string }>(w.db, 'SELECT body_tech FROM questions');
    assert.doesNotMatch(q.body_tech, /last:/);
  }
});

test('the reason and the failed command are read only from a conflict, and only in the right shape', () => {
  const parsed = (raw: object) => {
    const r = parseResult('merge', raw);
    assert.ok(r.ok, JSON.stringify(raw));
    return r.value as MergeResult;
  };
  assert.deepEqual(parsed(CHECKS_FAILED), CHECKS_FAILED);
  for (const other of [{ outcome: 'error' }, { outcome: 'merged', sha: 'abc1234' }]) {
    assert.deepEqual(parsed({ ...other, why: 'checks', failed: CHECKS_FAILED.failed }), other);
  }
  for (const failed of [null, 'npm test', [], {}, { cmd: 5, exit: 1 }, { cmd: CMD, exit: '1' }, { cmd: CMD, exit: 1, output_tail: 5 }, { cmd: CMD, exit: 1, output_tail: 'x'.repeat(20_001) }]) {
    assert.deepEqual(parsed({ ...BASE, why: 'checks', failed }), { ...BASE, why: 'checks' }, JSON.stringify(failed)?.slice(0, 80));
  }
  assert.deepEqual(parsed({ ...BASE, why: 'gremlins' }), BASE);
});

test('a malformed failed command is left out, and a damaged stored result does not stop the next build', (t) => {
  const bad = sentBack(t, { ...CHECKS_FAILED, failed: { cmd: 5 } });
  assert.equal(bad.attempt().outcome, 'conflict');
  assert.doesNotMatch(bad.lastFailure(), /Output of the failing command/);
  for (const stored of ['null', '"text"', '[]', '{}', '{"failed":null}', '{"failed":"x"}', '{"failed":{"output_tail":5}}']) {
    const w = sentBack(t, CHECKS_FAILED);
    w.db.prepare("UPDATE jobs SET result=? WHERE kind='merge'").run(stored);
    const last = w.lastFailure();
    assert.ok(last.includes(CMD), stored);
    assert.doesNotMatch(last, /Output of the failing command/, stored);
  }
});

test("with the key 'checks' the reason arrives as it is, while the same word in the output is hidden", () => {
  const given: MergeResult = { ...BASE, detail: 'the checks failed', why: 'checks', failed: { cmd: 'run checks', exit: 1, output_tail: '3 checks failed' } };
  assert.deepEqual(hideResult('merge', given, ['checks']), {
    ...BASE, detail: 'the *** failed', why: 'checks', failed: { cmd: 'run ***', exit: 1, output_tail: '3 *** failed' },
  });
  // A word that is not one of the two is hidden like any other text.
  assert.deepEqual(hideResult('merge', { ...BASE, why: 'my checks' } as unknown as MergeResult, ['checks']), { ...BASE, why: 'my ***' });
});
