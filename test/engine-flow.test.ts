import test from 'node:test';
import assert from 'node:assert/strict';
import { branchName, escalate, next } from '../shared/flow.ts';
import type { FlowAttempt, FlowEvent, FlowPolicy, FlowTask, Stage, Transition } from '../shared/flow.ts';
import { isWordCode, words } from '../shared/words.ts';
import type { BuildResult } from '../shared/runner-api.ts';
process.env.TZ = 'UTC';

const policy: FlowPolicy = { projectStage: 'development', maxAttempts: 3 };
const attempt: FlowAttempt = { id: 'a1', n: 1 };
const task = (stage: Stage, over: Partial<FlowTask> = {}): FlowTask => ({ id: 'N-1', stage, attemptsCount: 0, solo: false, ...over });
const run = (t: FlowTask, e: FlowEvent, p: FlowPolicy = policy, a: FlowAttempt | null = attempt) => next(t, a, e, p);
const ok: BuildResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['a.ts'] };
const claim: FlowEvent = { type: 'claim', attemptId: 'a1', n: 1, machineId: 'm1', personId: null, tier: 'standard' };

interface Row { name: string; task: FlowTask; event: FlowEvent; policy?: FlowPolicy; attempt?: FlowAttempt | null; check: (t: Transition) => void }

const rows: Row[] = [
  { name: 'ready + claim -> building: an attempt, a build job, an assignment', task: task('ready'), event: claim, attempt: null, check: (t) => {
    assert.equal(t.stage, 'building');
    assert.deepEqual(t.jobs, [{ kind: 'build' }]);
    assert.deepEqual(t.phase, { phase: 'building' });
    assert.deepEqual(t.attemptCreate, { id: 'a1', n: 1, machineId: 'm1', personId: null, tier: 'standard', branch: 'loop/N-1-a1' });
    assert.deepEqual(t.events.map((e) => e.kind), ['assigned']);
    assert.equal(t.task.assignReason?.code, 'assign_free');
  } },
  { name: 'building + commits -> tests, waiting for the tests with a cause, and a checks job', task: task('building'), event: { type: 'build_done', result: ok }, check: (t) => {
    assert.equal(t.stage, 'tests');
    assert.deepEqual(t.jobs, [{ kind: 'checks' }]);
    assert.equal(t.phase?.phase, 'waiting_tests');
    assert.equal(t.phase?.cause?.code, 'waiting_tests');
    assert.deepEqual(t.attemptSet, { headSha: 'abc1234', baseSha: 'def5678', filesChanged: ['a.ts'] });
  } },
  { name: 'building + needs_you -> held with a question, not counted', task: task('building'), event: { type: 'build_done', result: { outcome: 'needs_you', files_changed: [], question: 'Which database?' } }, check: (t) => {
    assert.equal(t.stage, 'held');
    assert.equal(t.phase?.phase, 'held');
    assert.ok(t.phase?.cause);
    assert.equal(t.question?.kind, 'question');
    assert.equal(t.question?.body.code, 'question_engineer_asks');
    assert.deepEqual(t.attemptEnd?.counted, false);
    assert.equal(t.attemptEnd?.outcome, 'needs_you');
    assert.deepEqual(t.events.map((e) => e.kind), ['question']);
  } },
  { name: 'building + no commits -> back to ready, counted', task: task('building'), event: { type: 'build_done', result: { outcome: 'no_change', files_changed: [] } }, check: (t) => {
    assert.equal(t.stage, 'ready');
    assert.equal(t.task.attemptsCount, 1);
    assert.equal(t.attemptEnd?.counted, true);
    assert.equal(t.attemptEnd?.fail?.code, 'build_failed');
  } },
  { name: 'building + provider limit -> ready, not counted, waits for the limit', task: task('building', { attemptsCount: 1 }), event: { type: 'build_done', result: { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: Date.UTC(2026, 11, 20, 14, 10), tech: 'x' } } }, check: (t) => {
    assert.equal(t.stage, 'ready');
    assert.equal(t.task.attemptsCount, 1, 'the count stays');
    assert.equal(t.attemptEnd?.outcome, 'limit');
    assert.equal(t.attemptEnd?.counted, false);
    assert.equal(t.phase?.phase, 'waiting_limit');
    assert.equal(t.phase?.cause?.params.until, '14:10');
  } },
  { name: 'building + environment failure -> ready, not counted', task: task('building'), event: { type: 'build_done', result: { outcome: 'env_failed', files_changed: [], detail: 'disk full' } }, check: (t) => {
    assert.equal(t.stage, 'ready'); assert.equal(t.attemptEnd?.outcome, 'env_failed'); assert.equal(t.attemptEnd?.counted, false); assert.equal(t.task.attemptsCount, 0);
  } },
  { name: 'building + error / timeout / budget -> ready, counted', task: task('building'), event: { type: 'build_done', result: { outcome: 'timeout', files_changed: [] } }, check: (t) => {
    assert.equal(t.stage, 'ready'); assert.equal(t.attemptEnd?.counted, true); assert.equal(t.task.attemptsCount, 1);
  } },
  { name: 'tests: the checks job started -> the tests phase', task: task('tests'), event: { type: 'checks_started' }, check: (t) => {
    assert.equal(t.stage, 'tests'); assert.deepEqual(t.phase, { phase: 'tests' }); assert.deepEqual(t.jobs, []);
  } },
  { name: 'tests passed -> review (a review job)', task: task('tests'), event: { type: 'checks_done', result: { outcome: 'passed' } }, check: (t) => {
    assert.equal(t.stage, 'review'); assert.deepEqual(t.jobs, [{ kind: 'review' }]); assert.equal(t.phase?.phase, 'review');
  } },
  { name: 'tests passed in a Prototype -> straight to merging, no review', task: task('tests'), event: { type: 'checks_done', result: { outcome: 'passed' } }, policy: { projectStage: 'prototype', maxAttempts: 3 }, check: (t) => {
    assert.equal(t.stage, 'merging'); assert.deepEqual(t.jobs, [{ kind: 'merge' }]); assert.equal(t.phase?.phase, 'merging');
  } },
  { name: 'tests failed -> ready, attempts_count + 1, a fail text', task: task('tests'), event: { type: 'checks_done', result: { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: 'boom' } } }, check: (t) => {
    assert.equal(t.stage, 'ready');
    assert.equal(t.task.attemptsCount, 1);
    assert.deepEqual(t.attemptEnd, { outcome: 'checks_failed', counted: true, fail: { code: 'checks_failed', params: { n: 1, cmd: 'npm test', exit: 1 } } });
    assert.equal(t.phase?.phase, 'waiting_start');
    assert.deepEqual(t.events.map((e) => e.kind), ['moved']);
  } },
  { name: 'tests could not run -> still in tests, the same attempt tested again, not counted', task: task('tests'), event: { type: 'checks_done', result: { outcome: 'could_not_run', detail: 'timeout' } }, check: (t) => {
    assert.equal(t.stage, 'tests'); assert.deepEqual(t.jobs, [{ kind: 'checks' }]); assert.equal(t.attemptEnd, undefined); assert.equal(t.task.attemptsCount, undefined);
  } },
  { name: 'review pass -> merging, verdict kept', task: task('review'), event: { type: 'review_done', result: { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: 'ok' } } }, check: (t) => {
    assert.equal(t.stage, 'merging'); assert.deepEqual(t.jobs, [{ kind: 'merge' }]); assert.equal(t.attemptSet?.reviewVerdict?.pass, true);
  } },
  { name: 'review blocked -> ready, counted, verdict kept', task: task('review'), event: { type: 'review_done', result: { outcome: 'ok', verdict: { pass: false, blocking: 1, findings: [{ severity: 'blocking', text: 'x' }], summary: 'no' } } }, check: (t) => {
    assert.equal(t.stage, 'ready'); assert.equal(t.attemptEnd?.outcome, 'review_blocked'); assert.equal(t.task.attemptsCount, 1); assert.equal(t.attemptSet?.reviewVerdict?.blocking, 1);
  } },
  { name: 'review without a verdict -> still in review, the same attempt reviewed again, not counted', task: task('review'), event: { type: 'review_done', result: { outcome: 'error', detail: 'x' } }, check: (t) => {
    assert.equal(t.stage, 'review'); assert.deepEqual(t.jobs, [{ kind: 'review' }]); assert.equal(t.attemptEnd, undefined); assert.equal(t.task.attemptsCount, undefined);
  } },
  { name: 'review limit -> still in review, queued again, not counted, waiting_limit', task: task('review'), event: { type: 'review_done', result: { outcome: 'limit', limit: { window: 'week', tech: 'x' } } }, check: (t) => {
    assert.equal(t.stage, 'review'); assert.deepEqual(t.jobs, [{ kind: 'review' }]); assert.equal(t.attemptEnd, undefined); assert.equal(t.phase?.phase, 'waiting_limit');
  } },
  { name: 'merged -> merged, the sha, an event, no more phases', task: task('merging'), event: { type: 'merge_done', result: { outcome: 'merged', sha: 'cafe1234' } }, check: (t) => {
    assert.equal(t.stage, 'merged'); assert.equal(t.task.mergedSha, 'cafe1234'); assert.equal(t.phase, null); assert.deepEqual(t.jobs, []);
    assert.deepEqual(t.attemptEnd, { outcome: 'merged', counted: true }); assert.deepEqual(t.events.map((e) => e.kind), ['merged']);
    assert.equal(t.events[0].text.params.reviewed, true);
  } },
  { name: 'merged in a Prototype says it was not reviewed', task: task('merging'), event: { type: 'merge_done', result: { outcome: 'merged', sha: 'cafe1234' } }, policy: { projectStage: 'prototype', maxAttempts: 3 }, check: (t) => {
    assert.equal(t.events[0].text.params.reviewed, false);
    assert.doesNotMatch(words(t.events[0].text.code, t.events[0].text.params).plain, /review/);
  } },
  { name: 'merge conflict -> ready, solo, counted', task: task('merging'), event: { type: 'merge_done', result: { outcome: 'conflict', files: ['a.ts', 'b.ts'], base: 'origin/main' } }, check: (t) => {
    assert.equal(t.stage, 'ready'); assert.equal(t.task.solo, true); assert.equal(t.attemptEnd?.outcome, 'conflict'); assert.equal(t.task.attemptsCount, 1);
  } },
  { name: 'merge error -> still merging, the same attempt merged again, not counted', task: task('merging'), event: { type: 'merge_done', result: { outcome: 'error', detail: 'push refused' } }, check: (t) => {
    assert.equal(t.stage, 'merging'); assert.deepEqual(t.jobs, [{ kind: 'merge' }]); assert.equal(t.attemptEnd, undefined); assert.equal(t.task.attemptsCount, undefined);
  } },
  { name: 'the runner failed at the job -> the step runs again, not counted', task: task('tests'), event: { type: 'job_failed', error: 'out of memory' }, check: (t) => {
    assert.equal(t.stage, 'tests'); assert.deepEqual(t.jobs, [{ kind: 'checks' }]); assert.equal(t.attemptEnd, undefined); assert.equal(t.task.attemptsCount, undefined);
  } },
  { name: 'a lost lease -> ready, lost, not counted, an asleep phase with its cause', task: task('building', { attemptsCount: 1 }), event: { type: 'lease_lost', machineName: 'This laptop', since: '01:22' }, check: (t) => {
    assert.equal(t.stage, 'ready'); assert.equal(t.attemptEnd?.outcome, 'lost'); assert.equal(t.attemptEnd?.counted, false); assert.equal(t.task.attemptsCount, 1);
    assert.equal(t.phase?.phase, 'asleep');
    assert.match(words(t.phase!.cause!.code, t.phase!.cause!.params).plain, /This laptop has not answered since 01:22/);
  } },
  { name: 'the third counted failure -> held with a question, not a fourth attempt', task: task('tests', { attemptsCount: 2 }), event: { type: 'checks_done', result: { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } } }, attempt: { id: 'a3', n: 3 }, check: (t) => {
    assert.equal(t.stage, 'held'); assert.equal(t.task.attemptsCount, 3);
    assert.equal(t.phase?.phase, 'held'); assert.ok(t.phase?.cause);
    assert.equal(t.question?.body.code, 'question_attempts_cap');
    assert.deepEqual(t.events.map((e) => e.kind), ['moved', 'question']);
    assert.ok(t.question!.choices.some((c) => c.primary));
  } },
  { name: 'the cap is the policy, not a constant', task: task('tests', { attemptsCount: 1 }), event: { type: 'checks_done', result: { outcome: 'failed', failed: { cmd: 'x', exit: 2, output_tail: '' } } }, policy: { projectStage: 'development', maxAttempts: 2 }, check: (t) => {
    assert.equal(t.stage, 'held');
  } },
  { name: 'a failure that does not count never reaches the cap', task: task('building', { attemptsCount: 2 }), event: { type: 'build_done', result: { outcome: 'limit', files_changed: [] } }, check: (t) => {
    assert.equal(t.stage, 'ready'); assert.equal(t.question, undefined);
  } },
  { name: 'a claim after two counted failures escalates the tier, with its event', task: task('ready', { attemptsCount: 2 }), event: { ...claim, n: 3, tier: 'standard' } as FlowEvent, attempt: null, check: (t) => {
    assert.equal(t.attemptCreate?.tier, 'strong'); assert.deepEqual(t.events.map((e) => e.kind), ['assigned', 'escalated']); assert.equal(t.task.assignReason?.code, 'assign_escalated');
  } },
];

for (const row of rows) {
  test(`flow: ${row.name}`, () => {
    const t = run(row.task, row.event, row.policy ?? policy, row.attempt === undefined ? attempt : row.attempt);
    assert.ok(t, 'the event should apply');
    row.check(t);
  });
}

test('flow: every wait and every recorded text names a code that has both wordings, and no waiting phase lacks a cause', () => {
  for (const row of rows) {
    const t = run(row.task, row.event, row.policy ?? policy, row.attempt === undefined ? attempt : row.attempt)!;
    if (t.phase && (t.phase.phase.startsWith('waiting_') || t.phase.phase === 'asleep')) assert.ok(t.phase.cause, `${row.name}: ${t.phase.phase} has no cause`);
    const causes = [t.phase?.cause, t.attemptEnd?.fail, t.task.assignReason, t.question?.body, ...t.events.map((e) => e.text)].filter((c): c is NonNullable<typeof c> => !!c);
    for (const c of causes) {
      assert.ok(isWordCode(c.code), `${row.name}: "${c.code}" has no words`);
      const w = words(c.code, c.params);
      assert.ok(w.tech && w.plain, `${row.name}: ${c.code} is missing a wording`);
    }
  }
});

test('flow: an event that does not fit where the task is changes nothing', () => {
  const cases: [Stage, FlowEvent][] = [
    ['ready', { type: 'build_done', result: ok }], ['building', { type: 'checks_done', result: { outcome: 'passed' } }], ['tests', { type: 'review_done', result: { outcome: 'ok' } }],
    ['review', { type: 'merge_done', result: { outcome: 'merged', sha: 'abc1234' } }], ['merged', { type: 'lease_lost' }], ['held', { type: 'job_failed', error: 'x' }],
    ['building', { type: 'checks_started' }], ['ready', claim], ['building', claim],
  ];
  for (const [stage, event] of cases) {
    const a = event.type === 'claim' && stage === 'ready' ? null : attempt;
    if (event.type === 'claim' && stage === 'ready') continue; // that one fits
    assert.equal(run(task(stage), event, policy, a), null, `${stage} + ${event.type}`);
  }
  assert.equal(run(task('building'), { type: 'build_done', result: ok }, policy, null), null, 'no attempt, no change');
});

test('flow: escalation goes one tier up after two failures, and stops at the top', () => {
  assert.equal(escalate('small', 1), 'small');
  assert.equal(escalate('small', 2), 'standard');
  assert.equal(escalate('standard', 2), 'strong');
  assert.equal(escalate('strong', 5), 'strong');
});

test('flow: the branch of an attempt', () => { assert.equal(branchName('N-154', 2), 'loop/N-154-a2'); });

test('flow: the function is pure: the same input gives the same answer and the input is not changed', () => {
  const t = task('tests', { attemptsCount: 1 });
  const copy = structuredClone(t);
  const e: FlowEvent = { type: 'checks_done', result: { outcome: 'failed', failed: { cmd: 'x', exit: 1, output_tail: '' } } };
  assert.deepEqual(run(t, e), run(t, e));
  assert.deepEqual(t, copy);
});
