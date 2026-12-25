import test from 'node:test';
import assert from 'node:assert/strict';
import { WORD_CODES, WAIT_CODES, words } from '../shared/words.ts';
import { DEFAULT_STUCK_LIMITS, detectStuck } from '../shared/stuck.ts';
import type { StuckFacts } from '../shared/stuck.ts';

test('same failure: plain says how many times and never the raw code', () => {
  const w = words('stuck_same_failure', { times: 3, fail: 'checks_failed' });
  assert.ok(w.plain.includes('3') && w.plain.includes('same way'));
  assert.ok(!w.plain.includes('checks_failed') && !w.plain.includes('_'));
  assert.ok(w.tech.includes('checks_failed'));
  assert.equal(w.plain, 'Stuck: it failed the same way 3 times in a row. The tests did not pass.');
});

test('long stage: plain names the stage and floors the hours', () => {
  const w = words('stuck_long_stage', { stage: 'review', hours: 5 });
  assert.ok(w.plain.includes('5 hours') && w.plain.includes('review'));
  assert.equal(w.plain, 'Stuck: it has been in review for 5 hours.');
  assert.ok(words('stuck_long_stage', { stage: 'review', hours: 1 }).plain.includes('1 hour.'));
  assert.ok(!words('stuck_long_stage', { stage: 'review', hours: 1 }).plain.includes('1 hours'));
  assert.ok(words('stuck_long_stage', { stage: 'tests', hours: 4.9 }).plain.includes('4 hours'));
  assert.ok(words('stuck_long_stage', { stage: 'merging', hours: 6 }).plain.includes('in review'));
});

test('with no params both read as fallback sentences', () => {
  assert.equal(words('stuck_same_failure').plain, 'Stuck: it failed the same way several times in a row.');
  assert.equal(words('stuck_long_stage').plain, 'Stuck: it has been in one stage for hours.');
});

test('real verdicts from detectStuck get plain words that differ from tech', () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const same: StuckFacts = {
    now, stage: 'building', stageSince: now,
    attempts: [1, 2].map((n) => ({ n, outcome: 'checks_failed', counted: true, failCode: 'checks_failed' })),
  };
  const long: StuckFacts = { now, stage: 'review', stageSince: now - (DEFAULT_STUCK_LIMITS.stageHours + 1) * 3_600_000, attempts: [] };
  for (const facts of [same, long]) {
    const v = detectStuck(facts);
    assert.ok(v.stuck);
    if (!v.stuck) continue;
    const w = words(v.code, v.params);
    assert.notEqual(w.plain, w.tech);
    assert.ok(w.plain.startsWith('Stuck: '));
  }
});

test('both codes are word codes and neither is a wait', () => {
  for (const c of ['stuck_same_failure', 'stuck_long_stage'] as const) {
    assert.ok(WORD_CODES.includes(c));
    assert.ok(!(WAIT_CODES as readonly string[]).includes(c));
  }
});
