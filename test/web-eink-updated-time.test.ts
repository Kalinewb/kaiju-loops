// V-727: in E-ink "Updated HH:MM" is how old the screen is: the time of the oldest answer on it, not of the last press.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, eventSources, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { closeStream, streamState } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');
const { timeOfDay } = await import('../shared/time-of-day.ts');

const HOUR = 60 * 60 * 1000;
const EINK = { 'vibmngr-appearance': 'eink' };
const BOARD = `GET /api/now?since=${new Date().setHours(0, 0, 0, 0)}`;
const broken = () => json(500, { error: 'The board could not be read.' });

/** Lets the test move the clock on; time still passes, so waiting for the screen keeps working. */
function clock(t: TestContext) {
  const real = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => real() + offset);
  return (hours: number) => { offset = hours * HOUR; };
}

const app = () => {
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] });
  return { router, element: () => createElement(RouterShell, { router, children: createElement(App) }) };
};
const open = (t: TestContext, saved: Record<string, string> = EINK) => mount(t, app().element, { saved });
const updated = (m: Mounted) => /Updated (\d\d:\d\d) · Update now/.exec(m.view())?.[1];
const boardReads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path.startsWith('/api/now?')).length;
const update = async (m: Mounted) => { await press(byText(m.box, 'button', 'Update now')); await m.settle(); };

test.afterEach(() => { closeStream(); resetAppearance(); });

test('a press that cannot read the board keeps the old time, the old board and shows why; the next one that works moves it', async (t) => {
  const at = clock(t);
  const m = await open(t);
  const first = updated(m);
  assert.ok(first);
  assert.match(m.view(), /Add a project/);

  at(2);
  m.net.on(BOARD, broken);
  await update(m);
  assert.equal(updated(m), first, 'the time stays');
  assert.match(m.view(), /Add a project/, 'the old board stays');
  assert.match(m.view(), /The board could not be read/);

  m.net.routes.delete(BOARD);
  await update(m);
  assert.ok(updated(m));
  assert.notEqual(updated(m), first);
});

test('when one read on the screen fails, the time is that of the older answer', async (t) => {
  const at = clock(t);
  const m = await open(t);
  const opened = updated(m);
  at(1);
  await update(m);
  const second = updated(m);
  assert.notEqual(second, opened);

  at(2);
  m.net.on('GET /api/loops', broken);
  await update(m);
  assert.equal(updated(m), second, 'the board is new, the loops are an hour old');
});

test('the time does not move before a held-back answer arrives', async (t) => {
  const at = clock(t);
  const m = await open(t);
  const first = updated(m);
  let release!: (r: Response) => void;
  const board = await (await fetch(BOARD.slice(4))).json() as object;
  m.net.on(BOARD, () => new Promise<Response>((done) => { release = done; }));

  at(2);
  await press(byText(m.box, 'button', 'Update now'));
  await act(async () => { await new Promise<void>((done) => setTimeout(done, 50)); });
  assert.equal(updated(m), first);

  await act(async () => release(json(200, board)));
  await m.settle();
  assert.notEqual(updated(m), first);
});

test('a screen where no read ever worked says "Not updated yet" and still has the button', async (t) => {
  let show!: () => void;
  const { element } = app();
  const Later = () => { const [on, set] = useState(false); show = () => set(true); return on ? element() : null; };
  const m = await mount(t, () => createElement(Later), { saved: EINK });
  const since = BOARD.slice(BOARD.indexOf('since='));
  for (const path of [`/api/now?${since}`, '/api/loops', '/api/questions', '/api/sample']) m.net.on(`GET ${path}`, broken);
  await act(async () => show());
  await m.settle();
  assert.match(m.view(), /Not updated yet · Update now/);
  assert.equal(updated(m), undefined);
  assert.ok(byText(m.box, 'button', 'Update now'));
});

test('switching from Dark to E-ink hours after opening reads the board once more and shows the new time', async (t) => {
  const at = clock(t);
  const m = await open(t, { 'vibmngr-appearance': 'dark' });
  const reads = boardReads(m);
  assert.equal(eventSources.length, 1);

  at(3);
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.startsWith('View:')));
  await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === 'eink'));
  const before = timeOfDay(Date.now());
  await m.settle();
  assert.equal(boardReads(m), reads + 1);
  assert.ok([before, timeOfDay(Date.now())].includes(updated(m)!), 'the time of the read at the switch, not of the opening');
  assert.equal(eventSources.length, 1, 'no new connection');
  assert.equal(eventSources[0].closed, true);
  assert.equal(streamState(), 'off');
});

test('opening the app in E-ink asks for the board once', async (t) => {
  const m = await open(t);
  assert.equal(boardReads(m), 1);
  assert.equal(eventSources.length, 0);
});

test('a read that belongs to a screen that was left does not count', async (t) => {
  const at = clock(t);
  const { router, element } = app();
  const m = await mount(t, element, { saved: EINK });
  const first = updated(m);
  at(2);
  m.net.on(BOARD, broken);
  await update(m);
  assert.equal(updated(m), first, 'held back by the board');

  await act(async () => { await router.navigate('/plan'); });
  await m.settle();
  assert.ok(updated(m));
  assert.notEqual(updated(m), first);
});
