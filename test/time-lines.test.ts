// One way to write a time: moveTime, resetLine, shortDay and timeOfDay agree, including for September.
import test from 'node:test';
import assert from 'node:assert/strict';
import { moveTime } from '../shared/now-status.ts';
import { resetLine } from '../shared/meter-reset.ts';
import { shortDay } from '../shared/insights.ts';
import { timeOfDay } from '../shared/time-of-day.ts';

test('moveTime: an older September move carries its day, a move today only the time', () => {
  const startOfDay = new Date(2026, 11, 20).getTime();
  assert.equal(moveTime(new Date(2026, 8, 15, 16, 12).getTime(), startOfDay), '15 Sep 16:12');
  assert.equal(moveTime(new Date(2026, 11, 20, 16, 12).getTime(), startOfDay), '16:12');
});

test('resetLine: a September reset on another day names the day', () => {
  const line = resetLine(new Date(2026, 8, 15, 16, 12).getTime(), new Date(2026, 8, 10, 9, 0).getTime());
  assert.ok(line?.includes('15 Sep'), String(line));
});

test('shortDay words a day and leaves anything else alone', () => {
  assert.equal(shortDay('2026-09-15'), '15 Sep');
  assert.equal(shortDay('not a day'), 'not a day');
  assert.equal(shortDay('2026-13-01'), '2026-13-01');
});

test('timeOfDay pads single digits', () => {
  assert.equal(timeOfDay(new Date(2026, 8, 15, 9, 5).getTime()), '09:05');
});
