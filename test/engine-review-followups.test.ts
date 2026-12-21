import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import type { ClaimedJob, Finding, JobResult, ReviewVerdict } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };
const follow = (text: string, path?: string): Finding => ({ severity: 'follow_up', text, ...(path && { path }) });
const verdict = (findings: Finding[], pass = true): ReviewVerdict =>
  ({ pass, blocking: findings.filter((f) => f.severity === 'blocking').length, findings, summary: 'Reviewed.' });

/** A task N-1 whose review job is claimed; `review(v)` reports the verdict. */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const claim = () => claimWork(ctx, m.machine_id, slots);
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  finish(claim()!, BUILD_OK);
  finish(claim()!, { outcome: 'passed' });
  const job = claim()!;
  assert.equal(job.payload.kind, 'review');
  const review = (v: ReviewVerdict) => { c.tick(2000); return finish(job, { outcome: 'ok', verdict: v }); };
  return { s, c, ctx, m, review };
}
const created = (db: ReturnType<typeof setup>['db']) => all<any>(db, "SELECT * FROM tasks WHERE source='review' ORDER BY seq");

test('a passing review with two follow-up findings leaves the task merging and makes two triage tasks that wait for the product manager', (t) => {
  const w = world(); t.after(w.s.close);
  w.review(verdict([follow('Rename the helper. It is confusing.', 'src/util.ts'), follow('Log the retry count')]));
  assert.equal(one(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'merging');
  const made = created(w.s.db);
  assert.deepEqual(made.map((x) => x.id), ['N-2', 'N-3']);
  assert.deepEqual(made.map((x) => x.title), ['Rename the helper.', 'Log the retry count']);
  for (const x of made) {
    assert.equal(x.stage, 'triage'); assert.equal(x.kind, 'chore'); assert.equal(x.source_ref, 'N-1');
    const open = all<any>(w.s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', x.id);
    assert.equal(open.length, 1); assert.equal(open[0].cause_code, 'waiting_pm');
    assert.ok(open[0].cause_tech && open[0].cause_plain, 'the cause has both wordings');
    assert.ok(all(w.s.db, "SELECT 1 FROM changes WHERE table_name='tasks' AND row_id=? AND actor='system'", x.id).length >= 1, 'each is in the undo log');
  }
  assert.equal(made[0].body, 'Rename the helper. It is confusing.\n\nWhere: src/util.ts');
  assert.equal(made[1].body, 'Log the retry count');
  // the board's triage column shows them with their cause
  const board = all<any>(w.s.db, "SELECT t.id, p.cause_code FROM tasks t JOIN phases p ON p.task_id=t.id AND p.ended_at IS NULL WHERE t.stage='triage' ORDER BY t.seq");
  assert.deepEqual(board.map((b) => [b.id, b.cause_code]), [['N-2', 'waiting_pm'], ['N-3', 'waiting_pm']]);
});

test('the same review reported again changes nothing: apply returns null and no task is added', (t) => {
  const w = world(); t.after(w.s.close);
  const attempt = one<{ id: string }>(w.s.db, 'SELECT id FROM attempts WHERE task_id=?', 'N-1').id;
  w.review(verdict([follow('Name the retry limit')]));
  assert.equal(created(w.s.db).length, 1);
  const replay = inTransaction(w.ctx, (ob) => applyEvent(w.ctx, ob, 'N-1', { type: 'review_done', result: { outcome: 'ok', verdict: verdict([follow('Document the cache')]) } }, attempt));
  assert.equal(replay, null);
  assert.equal(one(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'merging');
  assert.deepEqual(created(w.s.db).map((x) => x.title), ['Name the retry limit']);
});

test('a blocked review makes none', (t) => {
  const w = world(); t.after(w.s.close);
  w.review(verdict([{ severity: 'blocking', text: 'Breaks login' }, follow('Tidy the imports')], false));
  assert.equal(one(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'ready');
  assert.equal(created(w.s.db).length, 0);
});

test('a finding that equals an open task\'s title or body makes none; a dropped task does not count', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { stage: 'ready', title: 'Tidy the imports' });
  addTask(w.s.db, 'N-3', 3, { stage: 'ready', title: 'Other', body: 'Add a timeout to the fetch' });
  addTask(w.s.db, 'N-4', 4, { stage: 'dropped', title: 'Show the battery' });
  w.review(verdict([follow('  tidy the IMPORTS '), follow('add a timeout to the fetch'), follow('Show the battery'), follow('Show the battery')]));
  assert.deepEqual(created(w.s.db).map((x) => x.title), ['Show the battery'], 'one defect, one task');
  assert.equal(created(w.s.db)[0].id, 'N-5');
});

test('six follow-up findings make five tasks', (t) => {
  const w = world(); t.after(w.s.close);
  w.review(verdict(Array.from({ length: 6 }, (_, i) => follow(`Follow up number ${i + 1}`))));
  const made = created(w.s.db);
  assert.equal(made.length, 5);
  assert.deepEqual(made.map((x) => x.title), [1, 2, 3, 4, 5].map((i) => `Follow up number ${i}`));
});

test('a long first sentence is cut at 80 characters', (t) => {
  const w = world(); t.after(w.s.close);
  w.review(verdict([follow('x'.repeat(100))]));
  assert.equal(created(w.s.db)[0].title, 'x'.repeat(80));
});
