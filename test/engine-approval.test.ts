// The owner's approvals in the task flow (docs/PRODUCT.md, decisions of 2026-12-22): a change that needs the owner's OK waits
// in "Needs you" instead of merging, and "Merge it" starts the merge. Driven the way a runner does it (claimWork, finishWork)
// and answered through the questions route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { finishWork } from '../server/engine/report.ts';
import { next } from '../shared/flow.ts';
import type { FlowPolicy, FlowTask } from '../shared/flow.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { WAIT_CODES, isWordCode, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const slots = { free_engineer_slots: 1, free_test_slots: 1 };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [{ severity: 'follow_up', text: 'The name of the helper could be clearer.' }], summary: 'fine' } };
/** A pass with nothing to follow up, so no triage task is made. */
const QUIET: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'fine' } };
const built = (...files: string[]): JobResult => ({ outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: files });
const CHOICES = [{ label: 'Merge it', action: 'approve', primary: true }, { label: 'Send it back', action: 'retry' }, { label: 'Drop it', action: 'drop' }];

interface Options { quiet?: boolean; approvals?: string; stage?: 'prototype' | 'development' | 'maintained'; risk?: 'low' | 'medium' | 'high'; area?: boolean }

async function world(t: test.TestContext, o: Options = {}) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, clock());
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { projectStage: o.stage ?? 'development' });
  if (o.approvals !== undefined) s.db.prepare('UPDATE projects SET approvals=?').run(o.approvals);
  if (o.risk) s.db.prepare('UPDATE tasks SET risk=?').run(o.risk);
  if (o.area) s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES ('s0','p1','login and tokens','[\"server/auth/*\"]',0)").run();
  const claim = () => claimWork(ctx, m.machine_id, slots);
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  /** Builds the change and passes its tests; a Prototype goes on to the merge, the rest to the review. Returns nothing: the task is where the flow put it. */
  const toReviewed = (...files: string[]) => {
    finish(claim()!, built(...files));
    finish(claim()!, { outcome: 'passed' });
    if (o.stage === 'prototype') return;
    const review = claim()!;
    assert.equal(review.payload.kind, 'review');
    finish(review, o.quiet ? QUIET : PASS);
  };
  const task = () => one<any>(s.db, "SELECT * FROM tasks WHERE id='N-1'");
  const phase = () => all<any>(s.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  const mergeJobs = () => all<any>(s.db, "SELECT * FROM jobs WHERE kind='merge'");
  const questions = () => all<any>(s.db, 'SELECT * FROM questions ORDER BY created_at, rowid');
  const attempts = () => all<any>(s.db, 'SELECT * FROM attempts ORDER BY n');
  const answer = (choice: string) => s.call('POST', `/api/questions/${questions().find((q) => q.state === 'open').id}/answer`, { choice });
  return { ...s, ctx, claim, finish, toReviewed, task, phase, mergeJobs, questions, attempts, answer };
}
type World = Awaited<ReturnType<typeof world>>;

/** Both wordings of a recorded text exist, differ, and the plain one was written from the template. */
function bothWordings(code: string | null, tech: string | null, plain: string | null, label: string) {
  assert.ok(code && isWordCode(code), `${label}: a known code`);
  assert.ok(tech?.trim() && plain?.trim(), `${label}: both wordings`);
  assert.notEqual(tech, plain, `${label}: the two wordings differ`);
}

function assertNoWaitWithoutCause(w: World) {
  for (const p of all<any>(w.db, 'SELECT * FROM phases')) {
    if (!(p.phase.startsWith('waiting_') || p.phase === 'held' || p.phase === 'asleep')) continue;
    assert.ok(p.cause_code && p.cause_tech && p.cause_plain, `${p.phase} has a cause in both wordings`);
    assert.ok((WAIT_CODES as readonly string[]).includes(p.cause_code), `${p.phase}: ${p.cause_code} is a wait code`);
  }
}

test('with every change approved, a task that passes review is held for the owner: no merge job, one question with three choices', async (t) => {
  const w = await world(t, { approvals: '["every_change"]' });
  w.toReviewed('README.md');

  const task = w.task();
  assert.equal(task.stage, 'held');
  assert.equal(w.mergeJobs().length, 0, 'no merge job was made');
  assert.equal(all(w.db, "SELECT 1 FROM jobs WHERE state<>'done'").length, 0, 'nothing is queued');

  const [p, ...rest] = w.phase();
  assert.deepEqual(rest, [], 'one open wait');
  assert.equal(p.phase, 'held'); assert.equal(p.cause_code, 'held_for_ok');
  bothWordings(p.cause_code, p.cause_tech, p.cause_plain, 'the held phase');
  assert.equal(p.cause_plain_by, 'template');
  assert.equal(p.cause_plain, 'This change is ready. It waits for your OK before it joins the main line, because you asked to approve every change.');

  const qs = w.questions();
  assert.equal(qs.length, 1); assert.equal(qs[0].state, 'open');
  assert.equal(qs[0].kind, 'decision'); assert.equal(qs[0].task_id, 'N-1');
  assert.deepEqual(JSON.parse(qs[0].choices), CHOICES);
  assert.equal(qs[0].body_code, 'question_needs_ok');
  bothWordings(qs[0].body_code, qs[0].body_tech, qs[0].body_plain, 'the question');
  assert.equal(qs[0].body_plain_by, 'template');
  assert.match(qs[0].body_plain, /waits for your OK/);

  // What the review said is kept, and the follow-up task is still made.
  const [a, ...others] = w.attempts();
  assert.deepEqual(others, []);
  assert.equal(JSON.parse(a.review_verdict).pass, true);
  assert.equal(a.ended_at, null, 'the attempt that passed stays open: the merge uses it');
  assert.equal(all(w.db, "SELECT 1 FROM tasks WHERE source='review' AND source_ref='N-1'").length, 1, 'the follow-up task was made');
  assert.equal(all(w.db, "SELECT 1 FROM events WHERE task_id='N-1' AND kind='question'").length, 1);
  assertNoWaitWithoutCause(w);

  // The screen's list shows it with its three answers and cannot dismiss it.
  const listed = (await w.call('GET', '/api/questions')).json.questions;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].canDismiss, false);
  assert.deepEqual(listed[0].choices.map((c: any) => c.label), ['Merge it', 'Send it back', 'Drop it']);
});

test('"Merge it" makes exactly one merge job and moves the task to merging, with no Undo line', async (t) => {
  const w = await world(t, { approvals: '["every_change"]' });
  w.toReviewed('README.md');
  const changesBefore = all(w.db, 'SELECT 1 FROM changes').length;

  const r = await w.answer('Merge it');
  assert.equal(r.status, 200);
  assert.equal(r.json.changeId, null, 'no Undo line');
  assert.equal(r.headers.get('x-change-id'), null);
  assert.equal(all(w.db, 'SELECT 1 FROM changes').length, changesBefore, 'nothing was written to the undo log');

  assert.equal(w.task().stage, 'merging');
  assert.equal(w.mergeJobs().length, 1);
  assert.equal(w.mergeJobs()[0].state, 'queued');
  assert.equal(w.mergeJobs()[0].attempt_id, w.attempts()[0].id, 'the merge job is for the attempt that passed');
  assert.deepEqual(w.phase().map((p) => p.phase), ['merging']);
  assert.equal(w.questions()[0].state, 'answered'); assert.equal(w.questions()[0].answer, 'Merge it');
  assert.equal(w.attempts()[0].ended_at, null, 'the attempt goes on to the merge');

  // The merge goes through as for any change, and the same answer again is refused.
  const merge = w.claim()!;
  assert.equal(merge.payload.kind, 'merge');
  w.finish(merge, { outcome: 'merged', sha: 'cafe1234' });
  assert.equal(w.task().stage, 'merged');
  assert.equal(w.attempts()[0].outcome, 'merged');
  assert.equal((await w.call('POST', `/api/questions/${w.questions()[0].id}/answer`, { choice: 'Merge it' })).status, 409);
  assert.equal(w.mergeJobs().length, 1);
  assertNoWaitWithoutCause(w);
});

test('while the merge is still queued the owner can press Stop on the card', async (t) => {
  const w = await world(t, { approvals: '["every_change"]' });
  w.toReviewed('README.md');
  await w.answer('Merge it');
  const r = await w.call('POST', '/api/tasks/N-1/stop');
  assert.equal(r.status, 200);
  assert.equal(w.task().stage, 'held');
  assert.equal(w.phase()[0].cause_code, 'held_stopped');
});

test('"Send it back" puts the task in ready and ends the attempt: stopped, not counted; Undo opens it again', async (t) => {
  const w = await world(t, { approvals: '["every_change"]' });
  w.toReviewed('README.md');
  const attemptId = w.attempts()[0].id;

  const r = await w.answer('Send it back');
  assert.equal(r.status, 200);
  assert.ok(r.json.changeId, 'this answer can be undone');
  assert.equal(w.task().stage, 'ready');
  assert.equal(w.task().attempts_count, 0, 'not counted against the task');
  assert.deepEqual(w.phase().map((p) => p.phase), ['waiting_start']);
  assert.equal(w.mergeJobs().length, 0);
  const [a] = w.attempts();
  assert.equal(a.ended_at !== null, true); assert.equal(a.outcome, 'stopped'); assert.equal(a.counted, 0);
  bothWordings(a.fail_code, a.fail_tech, a.fail_plain, 'the attempt');
  assert.equal(all(w.db, 'SELECT 1 FROM attempts WHERE ended_at IS NULL').length, 0, 'a ready task carries no open attempt');

  // Undo: the question is back, the task is held for the OK again and the attempt is open again.
  const undone = await w.call('POST', `/api/undo/${r.json.changeId}`);
  assert.equal(undone.status, 200);
  assert.equal(w.task().stage, 'held');
  assert.equal(w.phase()[0].cause_code, 'held_for_ok');
  assert.equal(w.questions()[0].state, 'open');
  const back = w.attempts()[0];
  assert.equal(back.id, attemptId);
  assert.equal(back.ended_at, null); assert.equal(back.outcome, null); assert.equal(back.fail_code, null); assert.equal(back.counted, 0);
  // ... and "Merge it" still works on it.
  assert.equal((await w.answer('Merge it')).status, 200);
  assert.equal(w.task().stage, 'merging'); assert.equal(w.mergeJobs().length, 1);
});

test('a task sent back is built again as a new attempt, and never has two open', async (t) => {
  const w = await world(t, { approvals: '["every_change"]', quiet: true }); // no follow-up task to be claimed first
  w.toReviewed('README.md');
  await w.answer('Send it back');
  const build = w.claim()!;
  assert.equal(build.payload.kind, 'build');
  assert.deepEqual(w.attempts().map((a) => [a.n, a.ended_at === null]), [[1, false], [2, true]]);
  assert.equal(all(w.db, 'SELECT 1 FROM attempts WHERE ended_at IS NULL').length, 1);
});

test('"Drop it" drops the task and ends the attempt; Undo puts both back', async (t) => {
  const w = await world(t, { approvals: '["every_change"]' });
  w.toReviewed('README.md');
  const r = await w.answer('Drop it');
  assert.equal(r.status, 200);
  assert.equal(w.task().stage, 'dropped');
  assert.equal(w.phase().length, 0);
  assert.equal(w.mergeJobs().length, 0);
  assert.equal(w.attempts()[0].outcome, 'stopped'); assert.equal(w.attempts()[0].counted, 0);
  assert.equal(all(w.db, 'SELECT 1 FROM attempts WHERE ended_at IS NULL').length, 0, 'a dropped task carries no open attempt');
  assert.equal(w.questions()[0].state, 'answered');

  assert.equal((await w.call('POST', `/api/undo/${r.json.changeId}`)).status, 200);
  assert.equal(w.task().stage, 'held');
  assert.equal(w.phase()[0].cause_code, 'held_for_ok');
  assert.equal(w.attempts()[0].ended_at, null);
  assert.equal(w.questions()[0].state, 'open');
});

test('Undo is refused once the sent-back task has been built again, and nothing is changed', async (t) => {
  const w = await world(t, { approvals: '["every_change"]', quiet: true });
  w.toReviewed('README.md');
  const r = await w.answer('Send it back');
  assert.equal(w.claim()!.payload.kind, 'build');
  const undone = await w.call('POST', `/api/undo/${r.json.changeId}`);
  assert.equal(undone.status, 409);
  assert.equal(w.task().stage, 'building');
  assert.equal(all(w.db, 'SELECT 1 FROM attempts WHERE ended_at IS NULL').length, 1);
});

test('with approvals off (an empty list) the same task goes straight to merging, as before', async (t) => {
  const w = await world(t, { approvals: '[]', risk: 'high' });
  w.toReviewed('README.md');
  assert.equal(w.task().stage, 'merging');
  assert.equal(w.mergeJobs().length, 1);
  assert.equal(w.questions().length, 0);
  assert.deepEqual(w.phase().map((p) => p.phase), ['merging']);
});

test('with the default list a low-risk change merges without a question and a high-risk one waits', async (t) => {
  const low = await world(t, { risk: 'low' });
  assert.equal(one<any>(low.db, 'SELECT approvals FROM projects').approvals, '["high_risk"]');
  low.toReviewed('README.md');
  assert.equal(low.task().stage, 'merging'); assert.equal(low.mergeJobs().length, 1); assert.equal(low.questions().length, 0);

  const none = await world(t); // no risk level counts as medium
  none.toReviewed('README.md');
  assert.equal(none.task().stage, 'merging'); assert.equal(none.questions().length, 0);

  const high = await world(t, { risk: 'high' });
  high.toReviewed('README.md');
  assert.equal(high.task().stage, 'held'); assert.equal(high.mergeJobs().length, 0);
  const [q] = high.questions();
  assert.equal(high.questions().length, 1);
  assert.match(q.body_plain, /because it is a high-risk change\./);
  assert.match(high.phase()[0].cause_plain, /^This change is ready\. It waits for your OK before it joins the main line, because it is a high-risk change\.$/);
  assert.match(q.body_tech, /high_risk/);
  assertNoWaitWithoutCause(high);
});

test('a sensitive area asks for the OK only when the files the attempt really changed touch it', async (t) => {
  const touched = await world(t, { approvals: '["sensitive_area"]', area: true });
  touched.toReviewed('server/auth/login.ts');
  assert.equal(touched.task().stage, 'held');
  assert.match(touched.questions()[0].body_plain, /because it touches a sensitive area\./);

  const clear = await world(t, { approvals: '["sensitive_area"]', area: true });
  clear.toReviewed('README.md');
  assert.equal(clear.task().stage, 'merging'); assert.equal(clear.questions().length, 0);
});

test('a Prototype project with every change approved waits after its checks, with no review', async (t) => {
  const w = await world(t, { stage: 'prototype', approvals: '["every_change"]' });
  w.toReviewed('README.md');
  assert.equal(w.task().stage, 'held');
  assert.equal(w.mergeJobs().length, 0);
  assert.equal(all(w.db, "SELECT 1 FROM jobs WHERE kind='review'").length, 0, 'a Prototype has no review');
  assert.equal(w.questions().length, 1);
  assert.equal(w.attempts()[0].review_verdict, null);
  assert.equal(w.attempts()[0].ended_at, null);

  assert.equal((await w.answer('Merge it')).status, 200);
  assert.equal(w.task().stage, 'merging'); assert.equal(w.mergeJobs().length, 1);
  assert.deepEqual(all<any>(w.db, 'SELECT phase FROM phases ORDER BY started_at, rowid').map((p) => p.phase), ['waiting_start', 'building', 'waiting_tests', 'tests', 'held', 'merging']);
  assertNoWaitWithoutCause(w);
});

test('a Prototype project with the default list merges straight away', async (t) => {
  const w = await world(t, { stage: 'prototype' });
  w.toReviewed('README.md');
  assert.equal(w.task().stage, 'merging'); assert.equal(w.questions().length, 0);
});

test('the question that holds a task for an OK cannot be dismissed', async (t) => {
  const w = await world(t, { approvals: '["every_change"]' });
  w.toReviewed('README.md');
  const q = w.questions()[0];
  const before = JSON.stringify([all(w.db, 'SELECT * FROM questions'), all(w.db, 'SELECT * FROM tasks'), all(w.db, 'SELECT * FROM phases'), all(w.db, 'SELECT * FROM changes')]);
  const r = await w.call('POST', `/api/questions/${q.id}/dismiss`, {});
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'question_holds_task');
  assert.equal(r.json.error, words('question_holds_task').plain);
  assert.equal(JSON.stringify([all(w.db, 'SELECT * FROM questions'), all(w.db, 'SELECT * FROM tasks'), all(w.db, 'SELECT * FROM phases'), all(w.db, 'SELECT * FROM changes')]), before, 'nothing was changed');
  assert.equal(w.task().stage, 'held');
});

test('the owner cannot Stop or Start a task that waits for an OK; the question is the way out', async (t) => {
  const w = await world(t, { approvals: '["every_change"]' });
  w.toReviewed('README.md');
  assert.equal((await w.call('POST', '/api/tasks/N-1/stop')).status, 409);
  const start = await w.call('POST', '/api/tasks/N-1/start');
  assert.equal(start.status, 409);
  assert.equal(start.json.code, 'start_task_not_stopped');
  assert.equal(w.task().stage, 'held');
});

test('owner_approve changes nothing on a task that is not held for an OK', async (t) => {
  const w = await world(t, { approvals: '[]' });
  const approve = () => inTransaction(w.ctx, (ob) => applyEvent(w.ctx, ob, 'N-1', { type: 'owner_approve' }));
  const snapshot = () => JSON.stringify(['tasks', 'phases', 'jobs', 'events', 'attempts', 'questions', 'changes'].map((tb) => all(w.db, `SELECT * FROM ${tb}`)));
  const nothing = (stage: string) => { const before = snapshot(); assert.equal(approve(), null, stage); assert.equal(snapshot(), before, stage); assert.equal(w.task().stage, stage); };
  nothing('ready');
  const build = w.claim()!;
  nothing('building');
  w.finish(build, built('README.md'));
  w.finish(w.claim()!, { outcome: 'passed' });
  nothing('review');
  w.finish(w.claim()!, PASS);
  nothing('merging');
});

test('owner_approve on a task the owner stopped changes nothing', async (t) => {
  const w = await world(t, { approvals: '[]' });
  w.claim();
  assert.equal((await w.call('POST', '/api/tasks/N-1/stop')).status, 200);
  const snapshot = () => JSON.stringify([all(w.db, 'SELECT * FROM tasks'), all(w.db, 'SELECT * FROM phases'), all(w.db, 'SELECT * FROM jobs')]);
  const before = snapshot();
  assert.equal(inTransaction(w.ctx, (ob) => applyEvent(w.ctx, ob, 'N-1', { type: 'owner_approve' })), null);
  assert.equal(snapshot(), before);
});

// ---------- the state machine on its own ----------

const task = (o: Partial<FlowTask> = {}): FlowTask => ({ id: 'N-1', stage: 'review', attemptsCount: 0, solo: false, ...o });
const policy = (o: Partial<FlowPolicy> = {}): FlowPolicy => ({ projectStage: 'development', maxAttempts: 3, ...o });
const attempt = { id: 'a1', n: 1 };
const verdict = { pass: true, blocking: 0, findings: [], summary: 'fine' };

test('next(): a passed review with no policy field merges, as it always did', () => {
  const t = next(task(), attempt, { type: 'review_done', result: { outcome: 'ok', verdict } }, policy())!;
  assert.equal(t.stage, 'merging'); assert.deepEqual(t.jobs, [{ kind: 'merge' }]); assert.equal(t.question, undefined);
});

test('next(): a passed review that needs an OK holds the task, keeps the verdict and the attempt, and asks', () => {
  const t = next(task(), attempt, { type: 'review_done', result: { outcome: 'ok', verdict } }, policy({ needsOk: 'high_risk' }))!;
  assert.equal(t.stage, 'held'); assert.deepEqual(t.jobs, []);
  assert.deepEqual(t.phase, { phase: 'held', cause: { code: 'held_for_ok', params: { kind: 'high_risk' } } });
  assert.deepEqual(t.attemptSet, { reviewVerdict: verdict });
  assert.equal(t.attemptEnd, undefined, 'the attempt stays open');
  assert.equal(t.question!.kind, 'decision');
  assert.deepEqual(t.question!.body, { code: 'question_needs_ok', params: { kind: 'high_risk' } });
  assert.deepEqual(t.question!.choices, CHOICES);
});

test('next(): passed checks on a Prototype hold the task the same way', () => {
  const t = next(task({ stage: 'tests' }), attempt, { type: 'checks_done', result: { outcome: 'passed' } }, policy({ projectStage: 'prototype', needsOk: 'every_change' }))!;
  assert.equal(t.stage, 'held'); assert.deepEqual(t.jobs, []); assert.equal(t.phase!.cause!.code, 'held_for_ok');
  // The other stages go to the review first: the OK is asked for where the merge would start.
  const review = next(task({ stage: 'tests' }), attempt, { type: 'checks_done', result: { outcome: 'passed' } }, policy({ needsOk: 'every_change' }))!;
  assert.equal(review.stage, 'review'); assert.deepEqual(review.jobs, [{ kind: 'review' }]);
});

test('next(): a blocked review is not held for an OK', () => {
  const blocked = { pass: false, blocking: 1, findings: [{ severity: 'blocking' as const, text: 'It breaks.' }], summary: 'no' };
  const t = next(task(), attempt, { type: 'review_done', result: { outcome: 'ok', verdict: blocked } }, policy({ needsOk: 'every_change' }))!;
  assert.equal(t.stage, 'ready'); assert.equal(t.question, undefined);
});

test('next(): owner_approve starts the merge of a task held for an OK, and nothing else', () => {
  const held = task({ stage: 'held', heldForOk: true });
  const t = next(held, attempt, { type: 'owner_approve' }, policy())!;
  assert.equal(t.stage, 'merging'); assert.deepEqual(t.jobs, [{ kind: 'merge' }]); assert.deepEqual(t.phase, { phase: 'merging' });
  assert.equal(t.question, undefined); assert.equal(t.attemptEnd, undefined);
  for (const stage of ['triage', 'ready', 'building', 'tests', 'review', 'merging', 'merged', 'dropped'] as const) {
    assert.equal(next(task({ stage, heldForOk: true }), attempt, { type: 'owner_approve' }, policy()), null, stage);
  }
  assert.equal(next(task({ stage: 'held' }), attempt, { type: 'owner_approve' }, policy()), null, 'held for another reason');
  assert.equal(next(held, null, { type: 'owner_approve' }, policy()), null, 'with no open attempt');
});

test('the two new codes have a technical and a plain wording, one reason per kind, and the plain one uses no id or model name', () => {
  assert.ok((WAIT_CODES as readonly string[]).includes('held_for_ok'));
  for (const code of ['held_for_ok', 'question_needs_ok'] as const) {
    assert.ok(isWordCode(code), code);
    for (const kind of ['every_change', 'high_risk', 'sensitive_area', undefined]) {
      const w = words(code, { kind });
      assert.notEqual(w.tech, w.plain);
      assert.match(w.plain, /^This change is ready\. It waits for your OK before it joins the main line/);
      assert.doesNotMatch(w.plain, /every_change|high_risk|sensitive_area|[_`{}]/);
    }
  }
  const reasons = ['every_change', 'high_risk', 'sensitive_area'].map((kind) => words('held_for_ok', { kind }).plain);
  assert.equal(new Set(reasons).size, 3, 'one reason text per approval kind');
  assert.equal(words('held_for_ok', { kind: 'high_risk' }).plain, 'This change is ready. It waits for your OK before it joins the main line, because it is a high-risk change.');
});
