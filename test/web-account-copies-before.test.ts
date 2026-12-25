// The Account page's copies kept just before one was put back (web/src/screens/account/SafetyCopies.tsx).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { dayMonth } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';

const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const ASKED = new Date(new Date().getFullYear(), 8, 13, 7, 0).getTime(), KEPT = new Date(new Date().getFullYear(), 8, 14, 8, 30).getTime();
const TITLE = 'Made before a copy was put back';
const LINE = 'Put one of these back to return to how things were before.';
const PUT = 'Put this copy back';
const asked = { name: 'vibmngr-asked.db', bytes: 1000, made: ASKED, why: 'asked' };
const kept = { name: 'vibmngr-kept-before-restore.db', bytes: 2000, made: KEPT, why: 'restore' };
const answer = (manual: object[]) => ({ daily: [], manual, last_error: null });
const when = (ms: number) => `${dayMonth(ms)} ${timeOfDay(ms)}`;

async function screen(t: TestContext, manual: object[]) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(SafetyCopies) }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' }); });
  m.net.on('GET /api/backups', () => answer(manual));
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  return m;
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const rows = (m: Mounted, label: string) => nodes(m).find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === label)?.childNodes.map((n) => n.textContent.replace(PUT, ''));
const headings = (m: Mounted) => nodes(m).filter((n) => n.nodeName === 'H3').map((n) => n.textContent);

test('without such a copy there is no group and no line', async (t) => {
  const m = await screen(t, [asked]);
  assert.deepEqual(headings(m), ['Made every day', 'Made when you asked']);
  assert.equal(m.view().includes(LINE), false);
});

test('such a copy has its own group under the asked ones, and is not listed there too', async (t) => {
  const m = await screen(t, [kept, asked]);
  assert.deepEqual(headings(m), ['Made every day', 'Made when you asked']);
  assert.ok(byText(m.box, 'h2', TITLE));
  assert.ok(byText(m.box, 'p', LINE));
  assert.deepEqual(rows(m, 'Made when you asked'), [`${when(ASKED)} · 1 KB`]);
  assert.deepEqual(rows(m, TITLE), [`${when(KEPT)} · 2 KB`]);
});

test('with only such a copy, the asked group says there is none', async (t) => {
  const m = await screen(t, [kept]);
  assert.equal(rows(m, 'Made when you asked'), undefined);
  assert.equal(m.view().split('None yet.').length - 1, 2);
  assert.deepEqual(rows(m, TITLE), [`${when(KEPT)} · 2 KB`]);
});

test('its button puts that copy back by its name', async (t) => {
  const m = await screen(t, [kept, asked]);
  const path = `/api/backups/manual/${kept.name}/restore`;
  m.net.on(`POST ${path}`, () => ({ ok: true, kept: 'vibmngr-next-before-restore.db', note: { code: 'copy_back_done', tech: 'put back', plain: 'Put back.' } }));
  const button = nodes(m).find((n) => n.attributes['aria-label'] === `${PUT}: ${when(KEPT)}`);
  await press(button);
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path), [path]);
});

test('an answer without why is drawn as before', async (t) => {
  const m = await screen(t, [{ name: kept.name, bytes: 2000, made: KEPT }, { name: asked.name, bytes: 1000, made: ASKED }]);
  assert.deepEqual(headings(m), ['Made every day', 'Made when you asked']);
  assert.deepEqual(rows(m, 'Made when you asked'), [`${when(KEPT)} · 2 KB`, `${when(ASKED)} · 1 KB`]);
});
