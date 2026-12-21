import test from 'node:test';
import assert from 'node:assert/strict';
import { STOPPABLE, next } from '../shared/flow.ts';
import type { FlowAttempt, FlowPolicy, FlowTask, Stage, Transition } from '../shared/flow.ts';
import { isWordCode, words } from '../shared/words.ts';

const policy: FlowPolicy = { projectStage: 'development', maxAttempts: 3 };
const attempt: FlowAttempt = { id: 'a1', n: 2 };
const task = (stage: Stage): FlowTask => ({ id: 'N-1', stage, attemptsCount: 1, solo: false });
const ALL: Stage[] = ['triage', 'ready', 'building', 'tests', 'review', 'merging', 'merged', 'held', 'dropped'];

function need(t: Transition | null): Transition {
  assert.ok(t, 'a transition was expected');
  return t;
}

function codesOf(t: Transition): { code: string; params: Record<string, unknown> }[] {
  const out = t.events.map((e) => e.text);
  if (t.phase?.cause) out.push(t.phase.cause);
  if (t.attemptEnd?.fail) out.push(t.attemptEnd.fail);
  return out as { code: string; params: Record<string, unknown> }[];
}

function assertWords(t: Transition) {
  const cs = codesOf(t);
  assert.ok(cs.length > 0);
  for (const c of cs) {
    assert.ok(isWordCode(c.code), `${c.code} is a word code`);
    const w = words(c.code, c.params as never);
    assert.ok(w.tech.length > 0, `${c.code} has technical words`);
    assert.ok(w.plain.length > 0, `${c.code} has plain words`);
    assert.notEqual(w.tech, w.plain, `${c.code} wordings differ`);
  }
}

for (const open of [null, attempt]) {
  test(`owner_start from held -> ready, nothing queued, waiting for its start (${open ? 'with' : 'without'} an open attempt)`, () => {
    const t = need(next(task('held'), open, { type: 'owner_start' }, policy));
    assert.equal(t.stage, 'ready');
    assert.deepEqual(t.jobs, []);
    assert.deepEqual(t.phase, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } });
    assert.equal(t.events.length, 1);
    assert.equal(t.events[0].kind, 'moved');
    assert.equal(t.events[0].text.code, 'task_started');
    assert.deepEqual(t.events[0].data, { from: 'held', to: 'ready', by: 'owner' });
    assert.equal(t.attemptCreate, undefined);
    assert.equal(t.attemptSet, undefined);
    assert.equal(t.attemptEnd, undefined);
    assert.deepEqual(t.task, {});
    assert.equal(t.question, undefined);
    assertWords(t);
  });
}

for (const stage of ALL.filter((s) => s !== 'held')) {
  test(`owner_start from ${stage} is refused`, () => {
    assert.equal(next(task(stage), null, { type: 'owner_start' }, policy), null);
    assert.equal(next(task(stage), attempt, { type: 'owner_start' }, policy), null);
  });
}

test('STOPPABLE is the five stages the owner can stop', () => {
  assert.deepEqual([...STOPPABLE], ['ready', 'building', 'tests', 'review', 'merging']);
});

for (const stage of STOPPABLE) {
  test(`owner_stop from ${stage} -> held with no question; no attempt means no attemptEnd`, () => {
    const t = need(next(task(stage), null, { type: 'owner_stop' }, policy));
    assert.equal(t.stage, 'held');
    assert.deepEqual(t.jobs, []);
    assert.equal(t.question, undefined);
    assert.deepEqual(t.phase, { phase: 'held', cause: { code: 'held_stopped', params: {} } });
    assert.equal(t.events.length, 1);
    assert.equal(t.events[0].kind, 'moved');
    assert.equal(t.events[0].text.code, 'task_stopped');
    assert.equal(t.events[0].text.params.from, stage);
    assert.equal(t.events[0].text.params.n, undefined);
    assert.equal(t.attemptEnd, undefined);
    assert.deepEqual(t.task, {});
    assertWords(t);
  });

  test(`owner_stop from ${stage} with an open attempt ends it as stopped, not counted`, () => {
    const t = need(next(task(stage), attempt, { type: 'owner_stop' }, policy));
    assert.equal(t.stage, 'held');
    assert.deepEqual(t.jobs, []);
    assert.equal(t.question, undefined);
    assert.equal(t.phase?.phase, 'held');
    assert.equal(t.phase?.cause?.code, 'held_stopped');
    assert.equal(t.events.length, 1);
    assert.equal(t.events[0].text.code, 'task_stopped');
    assert.equal(t.events[0].text.params.from, stage);
    assert.equal(t.events[0].text.params.n, 2);
    assert.equal(t.attemptEnd?.outcome, 'stopped');
    assert.equal(t.attemptEnd?.counted, false);
    assert.equal(t.attemptEnd?.fail?.code, 'stopped');
    assert.deepEqual(t.task, {}, 'the attempts count does not change');
    assertWords(t);
  });
}

for (const stage of ['triage', 'held', 'merged', 'dropped'] as Stage[]) {
  test(`owner_stop from ${stage} is refused`, () => {
    assert.equal(next(task(stage), null, { type: 'owner_stop' }, policy), null);
    assert.equal(next(task(stage), attempt, { type: 'owner_stop' }, policy), null);
  });
}
