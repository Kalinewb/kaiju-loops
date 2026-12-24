// "Put this copy back" on the Account page's safety copies (web/src/screens/account/SafetyCopies.tsx).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, dialogs, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { dayMonth } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';

const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const TODAY = new Date(new Date().getFullYear(), 8, 15, 9, 5).getTime(), BEFORE = new Date(new Date().getFullYear(), 8, 14, 23, 40).getTime(), ASKED = new Date(new Date().getFullYear(), 8, 13, 7, 0).getTime();
const daily = (name: string, made: number) => ({ name, day: '2026-09-15', bytes: 1000, made: new Date(made).toISOString() });
const FULL = {
  daily: [daily('vibmngr-2026-09-15.db', TODAY), daily('vibmngr-2026-09-14.db', BEFORE)],
  manual: [{ name: 'vibmngr asked #1.db', bytes: 1000, made: ASKED }],
  last_error: null,
};
const EMPTY = { daily: [], manual: [], last_error: null };
const PUT = 'Put this copy back';
const LINE = 'Putting a copy back replaces your projects, tasks and settings with the ones in it. VibMngr first makes a copy of how things are now, so you can undo it, and keeps the ten newest of these. Your password, logins and access tokens stay.';
const NOTE = 'The safety copy was put back.';
const WORKING = 'A computer is working on a task right now.';
const ASKED_PATH = `/api/backups/manual/${encodeURIComponent('vibmngr asked #1.db')}/restore`;
const KEPT_PATH = '/api/backups/manual/vibmngr-kept.db/restore';
const DONE = { ok: true, kept: 'vibmngr-kept.db', note: { code: 'copy_back_done', tech: 'put back', plain: NOTE } };

async function screen(t: TestContext, answer: () => object = () => FULL) {
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(Fragment, null, createElement(SafetyCopies), createElement(ToastHost)) }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' }); });
  m.net.on('GET /api/backups', answer);
  await press(byText(m.box, 'button', 'Try again'));
  await m.settle();
  return m;
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const buttons = (m: Mounted) => nodes(m).filter((n) => n.nodeName === 'BUTTON' && n.textContent === PUT);
const posts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST').map((s) => s.path);
const alerts = (m: Mounted) => nodes(m).filter((n) => n.attributes.role === 'alert');
const focused = () => (document as any).activeElement as Node_;
const label = (ms: number) => `${PUT}: ${dayMonth(ms)} ${timeOfDay(ms)}`;
const reread = async (m: Mounted) => { await act(async () => new Promise<void>((done) => setTimeout(done, 120))); await m.settle(); };

test('each row has its button with its own name, and the line shows only when there is a copy', async (t) => {
  const m = await screen(t);
  assert.deepEqual(buttons(m).map((n) => n.attributes['aria-label']), [label(TODAY), label(BEFORE), label(ASKED)]);
  assert.ok(byText(m.box, 'p', LINE));
});

test('without a copy there is no button and no line', async (t) => {
  const m = await screen(t, () => EMPTY);
  assert.equal(buttons(m).length, 0);
  assert.equal(m.view().includes('Putting a copy back'), false);
});

test('two presses send one request, the note shows with Undo, and Undo puts back the kept copy', async (t) => {
  const m = await screen(t);
  let answer!: () => void;
  m.net.on(`POST ${ASKED_PATH}`, () => new Promise<object>((done) => { answer = () => done(DONE); }));
  m.net.on(`POST ${KEPT_PATH}`, () => DONE);
  const button = buttons(m)[2]!;
  await act(async () => { props(button).onClick(); props(button).onClick(); });
  assert.ok([...buttons(m), byText(m.box, 'button', 'Make a copy now')!].every((n) => props(n).disabled));
  await act(async () => { answer(); });
  await reread(m);
  assert.deepEqual(posts(m), [ASKED_PATH]);
  assert.equal(dialogs(m.box).length, 0);
  assert.ok(m.view().includes(NOTE));
  assert.equal(focused().attributes['aria-label'], label(ASKED));
  await press(byText(m.box, 'button', 'Undo'));
  await reread(m);
  assert.deepEqual(posts(m), [ASKED_PATH, KEPT_PATH]);
  assert.ok(m.view().includes('Undone.'));
});

test('when the pressed row is gone afterwards, the keyboard goes to the heading', async (t) => {
  let now: object = FULL;
  const m = await screen(t, () => now);
  m.net.on(`POST ${ASKED_PATH}`, () => { now = { ...FULL, manual: [] }; return DONE; });
  await press(buttons(m)[2]);
  await reread(m);
  assert.equal(focused().nodeName, 'H2');
  assert.equal(focused().textContent, 'Safety copies');
});

test('a refusal is shown and focused, offers no Undo, and the next press removes it', async (t) => {
  const m = await screen(t);
  m.net.on(`POST ${ASKED_PATH}`, () => json(409, { code: 'copy_back_working', tech: WORKING, error: WORKING }));
  await press(buttons(m)[2]);
  await m.settle();
  assert.deepEqual(alerts(m).map((n) => n.textContent), [WORKING]);
  assert.equal(focused(), alerts(m)[0]);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
  let answer!: () => void;
  m.net.on(`POST ${ASKED_PATH}`, () => new Promise<object>((done) => { answer = () => done(DONE); }));
  await press(buttons(m)[2]);
  assert.equal(alerts(m).length, 0);
  await act(async () => { answer(); });
  await reread(m);
});

test('opening the page puts nothing back', async (t) => {
  const m = await screen(t);
  assert.deepEqual(posts(m), []);
});
