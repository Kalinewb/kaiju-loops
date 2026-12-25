// The pure rule of the owner's weekly and daily limits (shared/usage-limits.ts): under a limit work runs, at or over it
// work waits, and a setting that is missing or damaged means no limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { anyLimit, limitsFor, readLimitSettings, usageWait } from '../shared/usage-limits.ts';
import type { ProviderUse, UsageLimits } from '../shared/usage-limits.ts';
import { words } from '../shared/words.ts';

const NOW = Date.parse('2026-12-23T10:00:00Z');
const DAY_END = Date.parse('2026-12-24T00:00:00Z');
const WEEK_END = Date.parse('2026-12-28T00:00:00Z');
const NONE: UsageLimits = { week_pct: null, day_pct: null, week_usd: null, day_usd: null };

const use = (unit: 'pct' | 'usd', week: number, day: number): ProviderUse =>
  ({ unit, week: { used: week, until: WEEK_END }, day: { used: day, until: DAY_END } });

for (const [key, unit, window, until] of [['week_pct', 'pct', 'week', WEEK_END], ['day_pct', 'pct', 'day', DAY_END], ['week_usd', 'usd', 'week', WEEK_END], ['day_usd', 'usd', 'day', DAY_END]] as const) {
  test(`${key}: under it work runs, at and over it work waits`, () => {
    const limits = { ...NONE, [key]: 20 };
    const at = (used: number) => usageWait(limits, use(unit, window === 'week' ? used : 0, window === 'day' ? used : 0), NOW);
    assert.equal(at(19.99), undefined);
    assert.deepEqual(at(20), { window, unit, used: 20, limit: 20, until });
    assert.deepEqual(at(31), { window, unit, used: 31, limit: 20, until });
  });
}

test('a limit of the other unit is not asked, a window without a figure or already over holds nothing', () => {
  assert.equal(usageWait({ ...NONE, week_usd: 1, day_usd: 1 }, use('pct', 90, 90), NOW), undefined);
  assert.equal(usageWait({ ...NONE, week_pct: 1, day_pct: 1 }, use('usd', 90, 90), NOW), undefined);
  assert.equal(usageWait({ ...NONE, week_pct: 0, day_pct: 0 }, { unit: 'pct' }, NOW), undefined);
  assert.equal(usageWait({ ...NONE, week_pct: 1 }, use('pct', 90, 90), WEEK_END), undefined);
});

test('a limit of nothing lets nothing run, and a sum that misses the limit only by rounding is at it', () => {
  assert.equal(usageWait({ ...NONE, day_pct: 0 }, use('pct', 0, 0), NOW)?.window, 'day');
  assert.equal(usageWait({ ...NONE, day_usd: 1 }, use('usd', 0, 0.7 + 0.1 + 0.1 + 0.1), NOW)?.used, 1);
});

test('of a week wait and a day wait the later one counts', () => {
  const both = { ...NONE, week_pct: 10, day_pct: 10 };
  assert.equal(usageWait(both, use('pct', 50, 50), NOW)?.window, 'week');
  const weekEndsFirst: ProviderUse = { unit: 'pct', week: { used: 50, until: NOW + 1 }, day: { used: 50, until: DAY_END } };
  assert.equal(usageWait(both, weekEndsFirst, NOW)?.window, 'day');
});

test('a missing or unusable setting means no limit', () => {
  for (const value of [undefined, null, 7, 'twenty', [], {}, { week_pct: '80', day_pct: -1, week_usd: Infinity, day_usd: true, providers: 'all' }]) {
    const s = readLimitSettings(value);
    assert.equal(anyLimit(s), false, JSON.stringify(value));
    assert.deepEqual(limitsFor(s, 'v1'), NONE);
  }
});

test("a provider's own entry changes only what it names, and only for that provider", () => {
  const s = readLimitSettings({ week_pct: 80, day_pct: 20, providers: { v1: { day_pct: 5 }, v2: { week_pct: null }, v3: { day_pct: 'much' } } });
  assert.deepEqual(limitsFor(s, 'v1'), { ...NONE, week_pct: 80, day_pct: 5 });
  assert.deepEqual(limitsFor(s, 'v2'), { ...NONE, day_pct: 20 }, 'null lifts the general limit');
  assert.deepEqual(limitsFor(s, 'v3'), { ...NONE, week_pct: 80, day_pct: 20 }, 'an unusable value leaves the general one');
  assert.deepEqual(limitsFor(s, 'toString'), { ...NONE, week_pct: 80, day_pct: 20 });
  assert.equal(anyLimit(readLimitSettings({ providers: { v1: { day_usd: 2 } } })), true, 'a limit for one provider alone counts');
});

test('the words name the limit, the figures and the time, in dollars without the sign', () => {
  const w = (params: Record<string, string | number>) => words('waiting_own_limit', params);
  assert.equal(w({ window: 'week', unit: 'pct', used: 81, limit: 80, next: '22:00 on Sunday' }).plain,
    "Your weekly limit is reached: 81% of the AI plan's week was used, and you allow 80%. Work goes on at 22:00 on Sunday.");
  assert.equal(w({ window: 'day', unit: 'pct', used: 20, limit: 20, next: '00:00 on Thursday' }).plain,
    "Your daily limit is reached: 20% of the AI plan's week was used today, and you allow 20% a day. Work goes on at 00:00 on Thursday.");
  assert.equal(w({ window: 'week', unit: 'usd', used: 10.5, limit: 10, next: '00:00 on Monday' }).plain,
    'Your weekly limit is reached: 10.5 dollars were spent this week, and you allow 10 dollars a week. Work goes on at 00:00 on Monday.');
  assert.equal(w({ window: 'day', unit: 'usd', used: 1, limit: 1, next: '00:00 on Thursday' }).plain,
    'Your daily limit is reached: 1 dollar was spent today, and you allow 1 dollar a day. Work goes on at 00:00 on Thursday.');
  assert.equal(w({ window: 'day', unit: 'usd', used: 1.5, limit: 1, next: '00:00 on Thursday' }).tech,
    "owner's day limit reached: 1.5 USD used, limit 1 USD · next start 00:00 on Thursday");
});
