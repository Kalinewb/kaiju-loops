// The Account page's "Safety copies" (web/src/screens/account/SafetyCopies.tsx).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { dayMonth } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';

const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const TODAY = new Date(new Date().getFullYear(), 8, 15, 9, 5).getTime(), BEFORE = new Date(new Date().getFullYear(), 8, 14, 23, 40).getTime(), ASKED = new Date(new Date().getFullYear(), 8, 13, 7, 0).getTime();
const daily = (name: string, made: number, bytes: number) => ({ name, day: '2026-09-15', bytes, made: new Date(made).toISOString() });
const FULL = {
  daily: [daily('vibmngr-2026-09-15.db', TODAY, 1_200_000), daily('vibmngr-2026-09-14.db', BEFORE, 340_000)],
  manual: [{ name: 'vibmngr-asked.db', bytes: 999_700, made: ASKED }],
  last_error: null as string | null,
};
const EMPTY = { daily: [], manual: [], last_error: null };
const HEAD = 'Safety copies';
const DONE = 'A safety copy was made.';

async function screen(t: TestContext, answer: () => Response | object, mode: 'simple' | 'advanced' = 'simple') {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(SafetyCopies) }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' }); });
  m.net.on('GET /api/backups', answer);
  // The first read happened before the answer was set: read again the way a person would.
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  return m;
}

const rows = (m: Mounted, label: string) => (m.box.all() as Node_[]).find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === label)?.childNodes.map((n) => n.textContent.replace('Put this copy back', ''));
const role = (m: Mounted, name: string) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === name).map((n) => n.textContent).filter(Boolean);
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/backups');
const reads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/backups').length;
const when = (ms: number) => `${dayMonth(ms)} ${timeOfDay(ms)}`;

test('both lists show day, time and size, newest first, without file names in Simple', async (t) => {
  const m = await screen(t, () => FULL);
  assert.deepEqual(rows(m, 'Made every day'), [`${when(TODAY)} · 1.2 MB`, `${when(BEFORE)} · 340 KB`]);
  assert.deepEqual(rows(m, 'Made when you asked'), [`${when(ASKED)} · 1.0 MB`]);
  assert.equal(m.view().includes('vibmngr-'), false);
  assert.ok(byText(m.box, 'h2', HEAD));
  assert.match(m.view(), /VibMngr copies its data every day and keeps the last seven\. The copies stay on the computer that runs VibMngr\. They hold your login, so they cannot be downloaded here\./);
});

test('Advanced shows the file names', async (t) => {
  const m = await screen(t, () => FULL, 'advanced');
  for (const name of ['vibmngr-2026-09-15.db', 'vibmngr-2026-09-14.db', 'vibmngr-asked.db']) assert.ok(m.view().includes(name), name);
});

test('empty lists say so, and no warning shows without a failure', async (t) => {
  const m = await screen(t, () => EMPTY);
  assert.equal(m.view().split('None yet.').length - 1, 2);
  assert.equal(m.view().includes('Warning'), false);
  assert.deepEqual(role(m, 'alert'), []);
});

test('a failed daily copy is said in words', async (t) => {
  const m = await screen(t, () => ({ ...FULL, last_error: "Today's safety copy could not be made." }));
  assert.ok(byText(m.box, 'p', "Warning: Today's safety copy could not be made."));
});

test('two presses make one copy, say so, and the new copy appears', async (t) => {
  let now: object = EMPTY;
  const m = await screen(t, () => now);
  let answer!: () => void;
  m.net.on('POST /api/backups', () => new Promise<object>((done) => { answer = () => { now = FULL; done({ ok: true, name: 'vibmngr-asked.db' }); }; }));
  const button = byText(m.box, 'button', 'Make a copy now')!;
  await act(async () => { props(button).onClick(); props(button).onClick(); });
  await act(async () => { answer(); });
  // The list reads again 60 ms after the change.
  await act(async () => new Promise<void>((done) => setTimeout(done, 120)));
  await m.settle();
  assert.equal(posts(m).length, 1);
  assert.deepEqual(role(m, 'status'), [DONE]);
  assert.deepEqual(rows(m, 'Made when you asked'), [`${when(ASKED)} · 1.0 MB`]);
});

test('a refusal shows the server\'s words and no success line', async (t) => {
  const m = await screen(t, () => EMPTY);
  m.net.on('POST /api/backups', () => json(500, { error: 'VibMngr could not make a safety copy.' }));
  await press(byText(m.box, 'button', 'Make a copy now'));
  await m.settle();
  assert.deepEqual(role(m, 'alert'), ['VibMngr could not make a safety copy.']);
  assert.equal(m.view().includes(DONE), false);
});

test('a failed read offers Try again, which reads again', async (t) => {
  let answer: () => Response | object = () => json(500, { error: 'No list today.' });
  const m = await screen(t, () => answer());
  assert.match(m.view(), /No list today\./);
  const before = reads(m);
  answer = () => EMPTY;
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  assert.equal(reads(m), before + 1);
  assert.ok(byText(m.box, 'h2', HEAD));
});

test('nothing offers a download', async (t) => {
  const m = await screen(t, () => FULL, 'advanced');
  const controls = (m.box.all() as Node_[]).filter((n) => n.nodeName === 'A' || n.nodeName === 'BUTTON');
  assert.deepEqual(controls.map((n) => n.textContent), ['Put this copy back', 'Put this copy back', 'Put this copy back', 'Make a copy now']);
});
