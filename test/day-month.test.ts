// dayMonth: the day and a fixed three-letter month, never a locale month name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MONTHS, dayMonth } from '../shared/day-month.ts';

test('day 15 of each month in UTC reads 15 Jan to 15 Dec, September exactly 15 Sep', () => {
  const want = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  assert.deepEqual([...MONTHS], want);
  want.forEach((m, i) => assert.equal(dayMonth(Date.UTC(2026, i, 15, 12), 'UTC'), `15 ${m}`));
  assert.equal(dayMonth(Date.UTC(2026, 8, 15, 12), 'UTC'), '15 Sep');
});

test('the day and month are taken in the given zone', () => {
  const at = Date.UTC(2026, 8, 15, 23, 30);
  assert.equal(dayMonth(at, 'Asia/Tokyo'), '16 Sep');
  assert.equal(dayMonth(at, 'UTC'), '15 Sep');
});

test('without a zone the local date is used', () => {
  const at = new Date(2026, 8, 5, 10, 0).getTime();
  assert.equal(dayMonth(at), '5 Sep');
});
