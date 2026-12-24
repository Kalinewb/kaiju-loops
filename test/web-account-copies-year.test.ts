// The Account page's safety copies of an earlier year say their year (web/src/screens/account/SafetyCopies.tsx).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { dayMonthYear } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';

const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const PUT = 'Put this copy back';
const YEAR = new Date().getFullYear();
// 14 Sep, so that the day exists in every year.
const at = (year: number) => new Date(year, 8, 14, 23, 40).getTime();
const copy = (name: string, made: number) => ({ name: `vibmngr-${name}.db`, bytes: 1000, made, why: 'asked' });

async function screen(t: TestContext, manual: object[]) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(SafetyCopies) }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' }); });
  m.net.on('GET /api/backups', () => ({ daily: [], manual, last_error: null }));
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  const nodes = m.box.all() as Node_[];
  return {
    rows: nodes.find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === 'Made when you asked')!.childNodes.map((n) => n.textContent.replace(PUT, '')),
    buttons: nodes.map((n) => n.attributes?.['aria-label']).filter((l): l is string => !!l?.startsWith(PUT)),
  };
}

test('a copy of last year shows its year in the row and in the button, one of this year shows none', async (t) => {
  const { rows, buttons } = await screen(t, [copy('now', at(YEAR)), copy('old', at(YEAR - 1))]);
  const now = `14 Sep ${timeOfDay(at(YEAR))}`, old = `14 Sep ${YEAR - 1} ${timeOfDay(at(YEAR - 1))}`;
  assert.deepEqual(rows, [`${now} · 1 KB`, `${old} · 1 KB`]);
  assert.deepEqual(buttons, [`${PUT}: ${now}`, `${PUT}: ${old}`]);
});

test('copies of one day and minute in two earlier years have different button names', async (t) => {
  const { buttons } = await screen(t, [copy('one', at(YEAR - 1)), copy('two', at(YEAR - 2))]);
  assert.deepEqual(buttons, [YEAR - 1, YEAR - 2].map((y) => `${PUT}: 14 Sep ${y} ${timeOfDay(at(y))}`));
});

test('around New Year the year is that of the zone, for the time and for now', () => {
  const eve = Date.UTC(2030, 11, 31, 20, 0), newYear = Date.UTC(2031, 0, 1, 2, 0);
  // Tokyo (UTC+9) is already in 2031 at `eve`; New York (UTC-5) is still in 2030 at `newYear`.
  assert.equal(dayMonthYear(eve, newYear, 'UTC'), '31 Dec 2030');
  assert.equal(dayMonthYear(eve, newYear, 'Asia/Tokyo'), '1 Jan');
  assert.equal(dayMonthYear(eve, newYear, 'America/New_York'), '31 Dec');
  assert.equal(dayMonthYear(newYear, eve, 'UTC'), '1 Jan 2031');
  assert.equal(dayMonthYear(newYear, eve, 'Asia/Tokyo'), '1 Jan');
  assert.equal(dayMonthYear(newYear, eve, 'America/New_York'), '31 Dec');
});

test('without a zone the local year is used', () => {
  const eve = new Date(2030, 11, 31, 23, 59).getTime(), newYear = new Date(2031, 0, 1, 0, 1).getTime();
  assert.equal(dayMonthYear(eve, newYear), '31 Dec 2030');
  assert.equal(dayMonthYear(newYear, eve), '1 Jan 2031');
  assert.equal(dayMonthYear(eve, eve), '31 Dec');
});
