// V-782: in E-ink the line says "Updating…" while a read of the screen is still running, so a slow press does not look ignored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { closeStream } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

const HOUR = 60 * 60 * 1000;
const BOARD = `GET /api/now?since=${new Date().setHours(0, 0, 0, 0)}`;
const LOOPS = 'GET /api/loops';

/** Lets the test move the clock on; time still passes, so waiting for the screen keeps working. */
function clock(t: TestContext) {
  const real = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => real() + offset);
  return (hours: number) => { offset = hours * HOUR; };
}

async function open(t: TestContext, appearance = 'eink') {
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterShell, { router, children: createElement(App) }), { saved: { 'vibmngr-appearance': appearance } });
  return { m, router };
}
const updated = (m: Mounted) => /Updated (\d\d:\d\d) · Update now/.exec(m.view())?.[1];
const updating = (m: Mounted) => m.view().includes('Updating…');
const button = (m: Mounted) => byText(m.box, 'button', 'Update now')!;
const wait = () => act(async () => { await new Promise<void>((done) => setTimeout(done, 50)); });

/** Holds back the next answers to `route`; `answer` sends the real one, `fail` a failure. */
async function hold(m: Mounted, route: string) {
  const real = await (await fetch(route.slice(4))).json() as object;
  let release!: (r: Response) => void;
  m.net.on(route, () => new Promise<Response>((done) => { release = done; }));
  // Not settle(): another read may still be held back.
  const send = async (r: Response) => { await act(async () => release(r)); await wait(); };
  return { answer: () => send(json(200, real)), fail: () => send(json(500, { error: 'The board could not be read.' })) };
}

test.afterEach(() => { closeStream(); resetAppearance(); });

test('after a press the line says "Updating…" after the old time, until the answer arrives and moves the time', async (t) => {
  const at = clock(t);
  const { m } = await open(t);
  const first = updated(m);
  assert.ok(first);
  assert.equal(updating(m), false);
  const status = find(m.box, (n) => props(n)?.role === 'status' && n.textContent === '')!;
  const board = await hold(m, BOARD);

  at(2);
  await press(button(m));
  await wait();
  assert.match(m.view(), new RegExp(`Updated ${first} · Update now\\s*Updating…`));
  assert.equal(status.textContent, 'Updating…', 'the same status element gets the text');

  await board.answer();
  assert.equal(updating(m), false);
  assert.equal(status.textContent, '');
  assert.notEqual(updated(m), first);
});

test('with two reads on the screen the word stays until the second has ended', async (t) => {
  const { m } = await open(t);
  const board = await hold(m, BOARD);
  const loops = await hold(m, LOOPS);

  await press(button(m));
  await wait();
  assert.equal(updating(m), true);

  await board.answer();
  assert.equal(updating(m), true, 'the loops are still being read');
  await loops.answer();
  assert.equal(updating(m), false);
});

test('a read that fails also ends the word, and the old time stays', async (t) => {
  const at = clock(t);
  const { m } = await open(t);
  const first = updated(m);
  const board = await hold(m, BOARD);

  at(2);
  await press(button(m));
  await wait();
  assert.equal(updating(m), true);

  await board.fail();
  assert.equal(updating(m), false);
  assert.equal(updated(m), first);
});

test('a held-back read of a screen that was left does not keep the word on the next screen', async (t) => {
  const { m, router } = await open(t);
  const board = await hold(m, BOARD);
  await press(button(m));
  await wait();
  assert.equal(updating(m), true);

  await act(async () => { await router.navigate('/plan'); });
  await wait();
  assert.match(m.view(), /Nothing to plan yet/);
  assert.ok(button(m));
  assert.equal(updating(m), false);
  await board.answer();
});

test('the button keeps the keyboard during the whole time, and there is still exactly one "Update now"', async (t) => {
  const { m } = await open(t);
  const board = await hold(m, BOARD);
  const pressed = button(m);
  const only = () => (m.box.all() as (typeof pressed)[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent === 'Update now');
  const unchanged = () => {
    assert.equal((globalThis.document as unknown as { activeElement: unknown }).activeElement, pressed);
    assert.deepEqual(only(), [pressed]);
    assert.ok(!props(pressed).disabled);
  };

  await press(pressed);
  await wait();
  assert.equal(updating(m), true);
  unchanged();

  await board.answer();
  assert.equal(updating(m), false);
  unchanged();
});

test('in Dark the word never shows, also while a read is held back', async (t) => {
  const { m } = await open(t, 'dark');
  const board = await hold(m, BOARD);
  const { refreshAll } = await import('../web/src/lib/resource.ts');
  const reads = () => m.net.sent.filter((s) => s.path.startsWith('/api/now?')).length;
  const before = reads();

  await act(async () => refreshAll());
  await wait();
  assert.equal(reads(), before + 1, 'a read is running');
  assert.equal(updating(m), false);
  await board.answer();
  assert.equal(updating(m), false);
});
