import test from 'node:test';
import assert from 'node:assert/strict';
import { PACE_MODES, decidePaceMode, type PaceMode, type Window } from '../shared/pace-modes.ts';
import { decidePace } from '../shared/pace.ts';

const HOUR = 3_600_000;
const now0 = Date.UTC(2026, 11, 22, 12);
const fLen = 5 * HOUR;
const wLen = 7 * 24 * HOUR;
const fStart = now0 - fLen / 2;
const five = (usedPct?: number): Window => ({ startsAt: fStart, resetsAt: fStart + fLen, usedPct });
const wStart = now0 - 2 * HOUR;
const wk = (usedPct?: number): Window => ({ startsAt: wStart, resetsAt: wStart + wLen, usedPct });

test('PACE_MODES is exactly the four modes', () => {
  assert.deepEqual([...PACE_MODES], ['five_hour', 'week', 'half', 'full']);
});

test('full: runs at 99%, waits only at a used up window or a hit limit', () => {
  const run = decidePaceMode({ mode: 'full', now: now0, week: wk(99), fiveHour: five(99) });
  assert.equal(run.run, true);
  assert.equal(run.engineers, 'max');
  assert.equal(run.hardTier, 'strong');
  const f = decidePaceMode({ mode: 'full', now: now0, week: wk(50), fiveHour: five(100) });
  assert.equal(f.run, false);
  assert.equal(f.cause?.code, 'waiting_limit');
  assert.equal(f.until, fStart + fLen);
  assert.equal(f.window, 'five_hour');
  const w = decidePaceMode({ mode: 'full', now: now0, week: wk(100), fiveHour: five(50) });
  assert.equal(w.until, wStart + wLen);
  assert.equal(w.window, 'week');
  const hit = decidePaceMode({ mode: 'full', now: now0, limitHitUntil: now0 + HOUR });
  assert.equal(hit.until, now0 + HOUR);
  assert.equal(hit.cause?.code, 'waiting_limit');
  assert.equal(hit.engineers, 'max');
  assert.equal(hit.hardTier, 'strong');
});

test('both windows used up: waits for the later reset and names it', () => {
  const d = decidePaceMode({ mode: 'five_hour', now: now0, week: wk(100), fiveHour: five(100) });
  assert.equal(d.until, wStart + wLen);
  assert.equal(d.window, 'week');
});

test('five_hour: the line is the 5-hour window, the week does not hold it', () => {
  assert.equal(decidePaceMode({ mode: 'five_hour', now: now0, fiveHour: five(40) }).run, true);
  const d = decidePaceMode({ mode: 'five_hour', now: now0, fiveHour: five(60) });
  assert.equal(d.run, false);
  assert.equal(d.cause?.code, 'waiting_pace');
  assert.equal(d.window, 'five_hour');
  assert.equal(d.until, fStart + 0.6 * fLen);
  assert.equal(d.engineers, 'normal');
  assert.equal(d.hardTier, 'standard');
  assert.equal(decidePaceMode({ mode: 'five_hour', now: now0, week: wk(90), fiveHour: five(10) }).run, true);
});

test('half: the line is 50 percent of the window', () => {
  assert.equal(decidePaceMode({ mode: 'half', now: now0, fiveHour: five(20) }).run, true);
  const d = decidePaceMode({ mode: 'half', now: now0, fiveHour: five(30) });
  assert.equal(d.run, false);
  assert.equal(d.until, fStart + 0.6 * fLen);
  const e = decidePaceMode({ mode: 'half', now: now0, fiveHour: five(50) });
  assert.equal(e.run, false);
  assert.equal(e.until, fStart + fLen);
});

test('week: the same as decidePace at three points of the week', () => {
  for (const frac of [0.1, 0.5, 0.9]) {
    const now = wStart + frac * wLen;
    for (const used of [frac * 100 - 5, frac * 100 + 10]) {
      const d = decidePaceMode({ mode: 'week', now, week: wk(used) });
      const ref = decidePace({ goal: 'steady', weekSharePct: 100, now, week: { startsAt: wStart, resetsAt: wStart + wLen }, usedPct: used });
      assert.equal(d.run, ref.run);
      assert.equal(d.until, ref.until);
      assert.equal(d.used, ref.used);
      assert.equal(d.allowed, ref.allowed);
    }
  }
  assert.equal(decidePaceMode({ mode: 'week', now: now0, week: wk(0), fiveHour: five(95) }).run, true);
  const d = decidePaceMode({ mode: 'week', now: now0, week: wk(0), fiveHour: five(100) });
  assert.equal(d.cause?.code, 'waiting_limit');
  assert.equal(d.window, 'five_hour');
});

test('an ended window holds nothing in any mode', () => {
  for (const mode of PACE_MODES) {
    const ended = (u: number): Window => ({ startsAt: now0 - 2 * HOUR, resetsAt: now0, usedPct: u });
    const d = decidePaceMode({ mode, now: now0, week: ended(100), fiveHour: ended(100) });
    assert.equal(d.run, true, mode);
    assert.equal(d.used, null);
    assert.equal(d.allowed, null);
  }
});

test('no figures at all: every mode runs', () => {
  for (const mode of PACE_MODES as readonly PaceMode[]) {
    const d = decidePaceMode({ mode, now: now0 });
    assert.equal(d.run, true, mode);
    assert.equal(d.used, null);
    assert.equal(d.allowed, null);
    const w = decidePaceMode({ mode, now: now0, week: wk(), fiveHour: five() });
    assert.equal(w.run, true, mode);
  }
});
