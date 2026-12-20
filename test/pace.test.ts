import test from 'node:test';
import assert from 'node:assert/strict';
import { decidePace, type PaceInput } from '../shared/pace.ts';

const HOUR = 3_600_000;
const startsAt = Date.UTC(2026, 11, 14, 15);
const length = 7 * 24 * HOUR;
const resetsAt = startsAt + length;
const half = startsAt + length / 2;
/** A week of 7 days, share 50, half way in: the line is at 25 percent. */
const decide = (over: Partial<PaceInput> = {}) =>
  decidePace({ goal: 'steady', weekSharePct: 50, now: half, week: { startsAt, resetsAt }, ...over });

test('steady: under the line runs', () => {
  assert.deepEqual(decide({ usedPct: 20 }), { run: true, used: 20, allowed: 25, engineers: 'normal', hardTier: 'standard' });
});

test('steady: over the line waits until the line catches up', () => {
  const next = startsAt + length * 0.6;
  assert.deepEqual(decide({ usedPct: 30 }), {
    run: false, cause: { code: 'waiting_pace', params: { used: 30, share: 25, next } }, until: next,
    used: 30, allowed: 25, engineers: 'normal', hardTier: 'standard',
  });
  assert.equal(decide({ usedPct: 30, now: next }).run, true);
  assert.equal(decide({ usedPct: 30, now: next - 1000 }).run, false);
});

test('steady: used equal to the line runs', () => {
  assert.equal(decide({ usedPct: 25 }).run, true);
});

test('steady: whole numbers in the params, unrounded values in the decision', () => {
  const d = decide({ usedPct: 30.4, weekSharePct: 33 });
  assert.equal(d.used, 30.4);
  assert.equal(d.allowed, 16.5);
  assert.equal(d.cause?.params.used, 30);
  assert.equal(d.cause?.params.share, 17);
  assert.ok(Number.isInteger(d.until));
  assert.equal(decide({ usedPct: 30.4, weekSharePct: 33, now: d.until }).run, true);
});

test('steady: at the very start of the week', () => {
  assert.equal(decide({ now: startsAt, usedPct: 0 }).run, true);
  const d = decide({ now: startsAt, usedPct: 1 });
  assert.equal(d.run, false);
  assert.equal(d.allowed, 0);
  assert.equal(d.until, startsAt + Math.ceil(length / 50));
});

test('steady: at the very end of the week', () => {
  assert.equal(decide({ now: resetsAt - 1, usedPct: 49 }).run, true);
  const over = decide({ now: resetsAt - 1, usedPct: 80 });
  assert.equal(over.run, false);
  assert.equal(over.until, resetsAt);
});

test('the line stays between nothing and the share', () => {
  assert.equal(decide({ now: startsAt - HOUR }).allowed, 0);
  assert.equal(decide({ now: resetsAt + HOUR }).allowed, 50);
});

test('figures from a week that has ended do not hold the loop', () => {
  for (const goal of ['steady', 'fast'] as const) {
    for (const now of [resetsAt, resetsAt + HOUR]) {
      assert.deepEqual([decide({ goal, now, usedPct: 100 }).run, decide({ goal, now, usedPct: 100 }).used], [true, null]);
    }
  }
  assert.equal(decide({ now: resetsAt, dollars: { weeklyBudgetUsd: 100, spentUsd: 90 } }).run, true);
});

test('the next time is never in the past and never after the reset', () => {
  for (const now of [startsAt - HOUR, startsAt, startsAt + 1, half, resetsAt - 1, resetsAt, resetsAt + HOUR]) {
    for (const usedPct of [0, 0.1, 25, 25.000001, 49.999, 50, 75, 100, 130]) {
      for (const goal of ['steady', 'fast'] as const) {
        const d = decide({ goal, now, usedPct });
        assert.equal(d.until, d.cause?.params.next);
        if (d.until !== undefined) assert.ok(d.until > now && d.until <= resetsAt, `${goal} ${now - startsAt} ${usedPct}`);
      }
    }
  }
});

test('dollars stand in for a provider that reports no limits', () => {
  const dollars = (spentUsd: number) => ({ dollars: { weeklyBudgetUsd: 200, spentUsd } });
  assert.equal(decide(dollars(40)).run, true);
  assert.equal(decide(dollars(50)).run, true);
  const over = decide(dollars(60));
  assert.deepEqual(over.cause, { code: 'waiting_pace', params: { used: 30, share: 25, next: startsAt + length * 0.6 } });
  assert.equal(over.used, 30);
});

test('a reported limit counts before the dollar figure', () => {
  assert.equal(decide({ usedPct: 10, dollars: { weeklyBudgetUsd: 100, spentUsd: 90 } }).run, true);
});

test('a weekly budget of zero spends nothing under steady', () => {
  const d = decide({ dollars: { weeklyBudgetUsd: 0, spentUsd: 0 } });
  assert.deepEqual(d.cause, { code: 'waiting_pace', params: { share: 0 } });
  assert.equal(d.run, false);
  assert.equal(d.until, undefined);
});

test('with neither figure steady runs and says it does not know', () => {
  const d = decide();
  assert.equal(d.run, true);
  assert.equal(d.used, null);
  assert.equal(d.allowed, 25);
});

test('a share of zero never runs under steady and names no time', () => {
  for (const over of [{}, { usedPct: 0 }, { now: resetsAt }, { dollars: { weeklyBudgetUsd: 100, spentUsd: 0 } }]) {
    const d = decide({ weekSharePct: 0, ...over });
    assert.equal(d.run, false);
    assert.equal(d.cause?.code, 'waiting_pace');
    assert.equal(d.until, undefined);
  }
});

test('fast: no line, the most engineers and the strong tier', () => {
  for (const usedPct of [undefined, 0, 80, 99.9]) {
    assert.deepEqual(decide({ goal: 'fast', usedPct }),
      { run: true, used: usedPct ?? null, allowed: null, engineers: 'max', hardTier: 'strong' });
  }
  assert.equal(decide({ goal: 'fast', weekSharePct: 0, usedPct: 60 }).run, true);
  assert.equal(decide({ goal: 'fast', dollars: { weeklyBudgetUsd: 10, spentUsd: 50 } }).run, true);
});

test('fast: a used up weekly limit waits for the reset', () => {
  for (const usedPct of [100, 112]) {
    assert.deepEqual(decide({ goal: 'fast', usedPct }), {
      run: false, cause: { code: 'waiting_limit', params: { used: usedPct, next: resetsAt } }, until: resetsAt,
      used: usedPct, allowed: null, engineers: 'max', hardTier: 'strong',
    });
  }
});

test('a hit limit waits until it lifts, under both goals', () => {
  const lifts = half + 3 * HOUR;
  for (const goal of ['steady', 'fast'] as const) {
    const d = decide({ goal, usedPct: 10, limitHitUntil: lifts });
    assert.equal(d.run, false);
    assert.equal(d.cause?.code, 'waiting_limit');
    assert.equal(d.cause?.params.next, lifts);
    assert.equal(d.until, lifts);
    assert.equal(decide({ goal, usedPct: 10, limitHitUntil: lifts, now: lifts }).run, true);
  }
  // Whatever else would be said: a share of zero, or a week that has ended.
  assert.equal(decide({ weekSharePct: 0, limitHitUntil: lifts }).cause?.code, 'waiting_limit');
  assert.equal(decide({ now: resetsAt, limitHitUntil: resetsAt + HOUR }).until, resetsAt + HOUR);
});

test('invalid input throws a plain error', () => {
  const bad: Partial<PaceInput>[] = [
    { week: { startsAt, resetsAt: startsAt } },
    { week: { startsAt: resetsAt, resetsAt: startsAt } },
    { week: { startsAt: NaN, resetsAt } },
    { week: { startsAt, resetsAt: Infinity } },
    { now: -1 },
    { weekSharePct: -1 },
    { weekSharePct: 101 },
    { weekSharePct: NaN },
    { usedPct: -5 },
    { usedPct: Infinity },
    { limitHitUntil: NaN },
    { dollars: { weeklyBudgetUsd: -1, spentUsd: 0 } },
    { dollars: { weeklyBudgetUsd: 10, spentUsd: NaN } },
  ];
  for (const over of bad) {
    assert.throws(() => decide(over), (e: Error) => /^The [a-zA-Z ]+ (must|cannot) [a-z0-9 ]+\.$/.test(e.message), JSON.stringify(over));
  }
});
