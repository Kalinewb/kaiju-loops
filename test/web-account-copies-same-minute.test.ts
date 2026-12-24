// The Account page's safety copies made in the same minute or second (web/src/screens/account/SafetyCopies.tsx).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { dayMonth } from '../shared/day-month.ts';
import { timeOfDay, timeOfDayWithSeconds } from '../shared/time-of-day.ts';

const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const at = (second: number, ms = 0, minute = 30) => new Date(new Date().getFullYear(), 8, 14, 8, minute, second, ms).getTime();
const PUT = 'Put this copy back';
const copy = (name: string, made: number, why: 'asked' | 'restore' = 'asked') => ({ name: `vibmngr-${name}.db`, bytes: 1000, made, why });

async function screen(t: TestContext, manual: object[], daily: object[] = []) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(SafetyCopies) }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' }); });
  m.net.on('GET /api/backups', () => ({ daily, manual, last_error: null }));
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  return m;
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const rows = (m: Mounted, label: string) => nodes(m).find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === label)?.childNodes.map((n) => n.textContent.replace(PUT, ''));
const buttons = (m: Mounted) => nodes(m).map((n) => n.attributes?.['aria-label']).filter((l): l is string => !!l?.startsWith(PUT));
const seconds = (ms: number) => `${dayMonth(ms)} ${timeOfDayWithSeconds(ms)}`;

function allDiffer(m: Mounted, count: number) {
  assert.equal(buttons(m).length, count);
  assert.equal(new Set(buttons(m)).size, count, buttons(m).join(', '));
}

test('two copies of one minute show their seconds in the row and in the button', async (t) => {
  const m = await screen(t, [copy('b', at(40), 'restore'), copy('a', at(5), 'restore')]);
  assert.deepEqual(rows(m, 'Made before a copy was put back'), [`${seconds(at(40))} · 1 KB`, `${seconds(at(5))} · 1 KB`]);
  assert.deepEqual(buttons(m), [`${PUT}: ${seconds(at(40))}`, `${PUT}: ${seconds(at(5))}`]);
  assert.match(buttons(m)[1]!, /08:30:05$/);
  allDiffer(m, 2);
});

test('a daily copy and an asked one of one minute show their seconds too', async (t) => {
  const m = await screen(t, [copy('asked', at(50))], [copy('daily', at(2))]);
  assert.deepEqual(rows(m, 'Made every day'), [`${seconds(at(2))} · 1 KB`]);
  assert.deepEqual(rows(m, 'Made when you asked'), [`${seconds(at(50))} · 1 KB`]);
  assert.deepEqual(buttons(m), [`${PUT}: ${seconds(at(2))}`, `${PUT}: ${seconds(at(50))}`]);
  allDiffer(m, 2);
});

test('two copies of one second are numbered, the oldest first', async (t) => {
  const m = await screen(t, [copy('newer', at(7, 900)), copy('older', at(7, 100))]);
  const first = `${seconds(at(7))} · 1 of 2`, second = `${seconds(at(7))} · 2 of 2`;
  assert.deepEqual(rows(m, 'Made when you asked'), [`${second} · 1 KB`, `${first} · 1 KB`]);
  assert.deepEqual(buttons(m), [`${PUT}: ${second}`, `${PUT}: ${first}`]);
  allDiffer(m, 2);
});

test('a copy alone in its minute reads as before', async (t) => {
  const alone = at(9, 0, 31);
  const m = await screen(t, [copy('alone', alone), copy('b', at(40)), copy('a', at(5))]);
  const usual = `${dayMonth(alone)} ${timeOfDay(alone)}`;
  assert.equal(rows(m, 'Made when you asked')![0], `${usual} · 1 KB`);
  assert.equal(buttons(m)[0], `${PUT}: ${usual}`);
  allDiffer(m, 3);
});

test('pressing one of two such buttons sends that copy by its name', async (t) => {
  const older = copy('older', at(7, 100));
  const m = await screen(t, [copy('newer', at(7, 900)), older]);
  const path = `/api/backups/manual/${older.name}/restore`;
  m.net.on(`POST ${path}`, () => ({ ok: true, kept: 'vibmngr-kept.db', note: { code: 'copy_back_done', tech: 'put back', plain: 'Put back.' } }));
  await press(nodes(m).find((n) => n.attributes?.['aria-label'] === `${PUT}: ${seconds(at(7))} · 1 of 2`));
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path), [path]);
});
