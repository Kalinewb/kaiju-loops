// A merge records 'conflict' for every change it sends back. Insights and Ask read the merge job's `why`, so tests
// that failed together with newer work, and a change that was taken back out, are not counted as a merge conflict.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AskAnswer } from '../shared/ask.ts';
import type { ClaimedJob, JobResult, MergeResult } from '../shared/runner-api.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { failureReasons } from '../server/insights.ts';
import { T0, addTask, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;
const CLASH: MergeResult = { outcome: 'conflict', files: ['src/theirs.txt'], base: 'origin/main', detail: 'Sent back.' };
const CHECKS: MergeResult = { ...CLASH, why: 'checks', failed: { cmd: 'npm test', exit: 1, output_tail: 'one failed' } };
const TAKEN_OUT: MergeResult = { ...CLASH, why: 'taken_out' };
const THREE = [['Change was taken back out', 1], ['Merge conflict', 1], ['Tests, together with newer work', 1]];

async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  seedProject(s.db, machine);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  let n = 0;
  /** A failed attempt on its own task. `results` are its merge jobs, oldest first; `undefined` is one with no result. */
  const attempt = (results: unknown[] = [], code = 'conflict', outcome = 'conflict') => {
    const task = `N-${++n}`;
    addTask(s.db, task, n);
    s.db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,1,?,?,?,1,?)')
      .run(`${task}-a`, task, T0, T0 + n * MIN, outcome, code);
    results.forEach((result, k) => s.db.prepare("INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, state, created_at, result) VALUES (?,'merge',?,?,'p1','done',?,?)")
      .run(`${task}-m${k}`, task, `${task}-a`, T0 + k, result === undefined ? null : JSON.stringify(result)));
  };
  const insights = () => failureReasons(s.db, { since: T0, until: NOW }).projects[0];
  const reasons = () => insights().reasons.map((r) => [r.plain, r.attempts]).sort();
  const ask = async (): Promise<AskAnswer> => {
    const r = await s.call('GET', `/api/ask?q=failed&since=${T0}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  return { attempt, insights, reasons, ask };
}

test('the three reasons a merge sends a change back are three reasons in Insights', async (t) => {
  const w = await world(t);
  w.attempt([CLASH]); w.attempt([CHECKS]); w.attempt([TAKEN_OUT]);
  const p = w.insights();
  assert.deepEqual(w.reasons(), THREE);
  assert.deepEqual(p.reasons.map((r) => r.tech).sort(), ['conflict', 'conflict_checks', 'conflict_taken_out']);
  assert.equal(p.basis, 3);
});

test('the same three are three groups in what Ask says failed today', async (t) => {
  const w = await world(t);
  w.attempt([CLASH]); w.attempt([CHECKS]); w.attempt([TAKEN_OUT]);
  const a = await w.ask();
  assert.deepEqual(a.groups.map((g) => [g.text.plain, g.count]).sort(), THREE);
  assert.equal(a.groups.reduce((n, g) => n + g.count, 0), 3);
});

test('an attempt goes by its newest merge job that has a result', async (t) => {
  const w = await world(t);
  w.attempt([CLASH, CHECKS, undefined]);
  assert.deepEqual(w.reasons(), [['Tests, together with newer work', 1]]);
  assert.deepEqual((await w.ask()).groups.map((g) => g.text.plain), ['Tests, together with newer work']);
});

test('a merge result that says nothing known reads as a merge conflict', async (t) => {
  const w = await world(t);
  for (const result of [null, 'checks', ['checks'], { why: 'something new' }, { why: ['checks'] }]) w.attempt([result]);
  assert.deepEqual(w.reasons(), [['Merge conflict', 5]]);
  assert.deepEqual((await w.ask()).groups.map((g) => [g.text.plain, g.count]), [['Merge conflict', 5]]);
});

test('an attempt with no merge job, or none with a result, reads as a merge conflict', async (t) => {
  const w = await world(t);
  w.attempt(); w.attempt([undefined]);
  assert.deepEqual(w.reasons(), [['Merge conflict', 2]]);
  assert.deepEqual((await w.ask()).groups.map((g) => [g.text.plain, g.count]), [['Merge conflict', 2]]);
});

test('an attempt whose checks failed before the merge is still Tests, and another code stays as it is', async (t) => {
  const w = await world(t);
  w.attempt([], 'checks_failed', 'checks_failed');
  w.attempt([CHECKS], 'checks_failed');
  assert.deepEqual(w.reasons(), [['Tests', 2]]);
  assert.deepEqual((await w.ask()).groups.map((g) => [g.text.plain, g.count]), [['Tests', 2]]);
});

test('a merge the server takes in from a computer is named by what it reported', async (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: unknown) => { c.tick(); finishWork(ctx, m.machine_id, job.id, { result: result as JobResult }); };
  finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['src/mine.txt'] });
  finish(claim(), { outcome: 'passed' });
  finish(claim(), { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } });
  const merge = claim();
  assert.equal(merge.payload.kind, 'merge');
  finish(merge, CHECKS);
  const reasons = failureReasons(s.db, { since: 0, until: NOW }).projects[0].reasons;
  assert.deepEqual(reasons.map((r) => [r.plain, r.attempts]), [['Tests, together with newer work', 1]]);
});
