import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STUCK_LIMITS, STUCK_STAGES, detectStuck, readStuckLimits } from '../shared/stuck.ts';
import type { StuckAttempt, StuckFacts } from '../shared/stuck.ts';

const H = 3_600_000;
const NOW = 100 * H;
const fail = (n: number, code: string | null = 'checks_failed', extra: Partial<StuckAttempt> = {}): StuckAttempt =>
  ({ n, outcome: 'checks_failed', counted: true, failCode: code, ...extra });
const facts = (o: Partial<StuckFacts> = {}): StuckFacts => ({ now: NOW, stage: 'ready', stageSince: NOW, attempts: [], ...o });
const same = (times: number) => ({ stuck: true, code: 'stuck_same_failure', params: { times, fail: 'checks_failed' } });

test('the defaults and the stages are as stated', () => {
  assert.deepEqual(DEFAULT_STUCK_LIMITS, { sameFailures: 2, stageHours: 4 });
  assert.deepEqual([...STUCK_STAGES], ['building', 'tests', 'review', 'merging']);
});

test('readStuckLimits keeps good whole numbers and falls back per key', () => {
  assert.deepEqual(readStuckLimits({}), DEFAULT_STUCK_LIMITS);
  assert.deepEqual(readStuckLimits('x'), DEFAULT_STUCK_LIMITS);
  assert.deepEqual(readStuckLimits(null), DEFAULT_STUCK_LIMITS);
  assert.deepEqual(readStuckLimits({ sameFailures: 3, stageHours: 8, other: 1 }), { sameFailures: 3, stageHours: 8 });
  for (const bad of [1, 11, 2.5, '3']) assert.deepEqual(readStuckLimits({ sameFailures: bad, stageHours: 8 }), { sameFailures: 2, stageHours: 8 });
  for (const bad of [0, 73, -1]) assert.deepEqual(readStuckLimits({ sameFailures: 3, stageHours: bad }), { sameFailures: 3, stageHours: 4 });
});

test('the same failure again is stuck, in any input order', () => {
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2)] })), same(2));
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1)] })), { stuck: false });
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2), fail(3)] })), same(3));
  assert.deepEqual(detectStuck(facts({ attempts: [fail(2), fail(1)] })), same(2));
});

test('uncounted attempts are skipped, other failures and merges break the run', () => {
  const limit = fail(2, null, { outcome: 'limit', counted: false });
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), limit, fail(3)] })), same(2));
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2, 'review_blocked'), fail(3)] })), { stuck: false });
  // newest merged: not stuck; a merge in the middle ends the run
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2), fail(3, 'checks_failed', { outcome: 'merged' })] })), { stuck: false });
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2, 'checks_failed', { outcome: 'merged' }), fail(3)] })), { stuck: false });
  // newest still running is skipped
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2), fail(3, null, { outcome: null })] })), same(2));
  // an empty failure code never counts
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1, ''), fail(2, '')] })), { stuck: false });
});

test('the limit for same failures can be changed', () => {
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2)] }), { sameFailures: 3, stageHours: 4 }), { stuck: false });
  assert.deepEqual(detectStuck(facts({ attempts: [fail(1), fail(2), fail(3)] }), { sameFailures: 3, stageHours: 4 }), same(3));
});

test('a long stage is stuck at the limit, not before', () => {
  assert.deepEqual(detectStuck(facts({ stage: 'tests', stageSince: NOW - 4 * H })),
    { stuck: true, code: 'stuck_long_stage', since: NOW - 4 * H, params: { stage: 'tests', hours: 4 } });
  assert.deepEqual(detectStuck(facts({ stage: 'tests', stageSince: NOW - 4 * H + 60_000 })), { stuck: false });
  assert.deepEqual(detectStuck(facts({ stage: 'tests', stageSince: NOW - 5 * H }), { sameFailures: 2, stageHours: 8 }), { stuck: false });
  assert.deepEqual(detectStuck(facts({ stage: 'ready', stageSince: NOW - 50 * H })), { stuck: false });
  assert.deepEqual(detectStuck(facts({ stage: 'tests', stageSince: NOW + H })), { stuck: false });
});

test('triage, held, merged and dropped are never stuck', () => {
  for (const stage of ['held', 'triage', 'merged', 'dropped']) {
    assert.deepEqual(detectStuck(facts({ stage, stageSince: NOW - 50 * H, attempts: [fail(1), fail(2)] })), { stuck: false }, stage);
  }
});

test('both signals: the same failure wins', () => {
  assert.deepEqual(detectStuck(facts({ stage: 'building', stageSince: NOW - 50 * H, attempts: [fail(1), fail(2)] })), same(2));
});
