import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LIMIT_FALLBACK_MS, RETRY_AFTER_MS, limitHold, retryHold } from '../server/engine/hold.ts';
import { timeOfDay } from '../shared/time-of-day.ts';

const ENDED = 1_800_000_000_000;

test('a limit with a reset time ahead holds until that time and names it and the window', () => {
  const reset = ENDED + 2 * 3_600_000;
  const h = limitHold(ENDED, reset, '5h');
  assert.equal(h.until, reset);
  assert.deepEqual(h.phase, { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: { window: '5h', until: timeOfDay(reset) } } });
});

test('a limit with no reset time, or one not after the end, holds for the fallback and names no time', () => {
  for (const reset of [null, ENDED, ENDED - 1000]) {
    const h = limitHold(ENDED, reset, null);
    assert.equal(h.until, ENDED + LIMIT_FALLBACK_MS);
    const cause = (h.phase as { cause: { code: string; params: Record<string, unknown> } }).cause;
    assert.equal(cause.code, 'waiting_limit');
    assert.equal(cause.params.until, undefined);
  }
});

test('a retry holds for the rest period and names its time of day', () => {
  const h = retryHold(ENDED);
  assert.equal(h.until, ENDED + RETRY_AFTER_MS);
  assert.deepEqual(h.phase, { phase: 'waiting_start', cause: { code: 'waiting_retry', params: { until: timeOfDay(ENDED + RETRY_AFTER_MS) } } });
});

test('triage and split do not write the two causes by hand', () => {
  for (const f of ['server/engine/triage.ts', 'server/engine/split.ts']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!src.includes("code: 'waiting_retry'"), f);
    assert.ok(!src.includes("code: 'waiting_limit'"), f);
  }
});
