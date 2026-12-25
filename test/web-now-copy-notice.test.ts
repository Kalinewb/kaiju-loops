// The notice on Now while today's safety copy cannot be made: when it shows, when it goes, and when it is read again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, json, mount } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { until } from './helpers/settle.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');
const { openStream } = await import('../web/src/lib/stream.ts');

const WHY = 'The safety copy could not be made because the disk is full.';
const LINK = 'See the safety copies';
const none = { tech: 'none', plain: 'None.' };
const now = (projects: number): NowAnswer => ({ projects, since: 0, cards: [], red: [], moves: [], figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 } });
const copies = (last_error: string | null) => ({ daily: [], manual: [], last_error });

type Answer = () => Response | object | Promise<Response | object>;

/** Draws Now at /now, with /other beside it to leave for. GET /api/backups answers `answer`, which a test may change. */
async function home(t: TestContext, o: { projects?: number; answer?: Answer; drawn?: (m: Mounted) => void } = {}) {
  const state: { answer: Answer } = { answer: o.answer ?? (() => copies(WHY)) };
  const router = createMemoryRouter([
    { path: '/now', element: createElement(NowScreen) },
    { path: '*', element: createElement('p', null, 'Another screen') },
  ], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.routes.set('GET /api/backups', () => state.answer());
  m.net.routes.set(`GET /api/now?since=${new Date().setHours(0, 0, 0, 0)}`, () => now(o.projects ?? 1));
  o.drawn?.(m);
  await act(async () => { setMe(m.net.me); refreshAll(); });
  await m.settle();
  return { ...m, state, router };
}
type Home = Awaited<ReturnType<typeof home>>;
const reads = (m: Mounted) => m.net.sent.filter((s) => s.method === 'GET' && s.path === '/api/backups').length;
const link = (m: Mounted) => find(m.box, (n) => n.nodeName === 'A' && n.textContent === LINK);
const announced = (m: Mounted) => find(m.box, (n) => (n.attributes.role === 'alert' || n.attributes.role === 'status') && n.textContent.includes('Warning'));
const shown = (m: Mounted) => m.view().includes('Warning:');
/** A message on the stream; the screen is left to read again. */
async function message(m: Home, topic: string) {
  const before = reads(m);
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic }) }); });
  await until(() => reads(m) > before, 'the safety copies read again');
  await m.settle();
}

test('a failed daily copy is said above the board, with the way to Account and no announcement', async (t) => {
  const m = await home(t);
  assertBefore(m.view(), `Warning: ${WHY}`, LINK);
  assertBefore(m.view(), LINK, 'Ready');
  assert.equal(link(m)!.attributes.href, '/account/copies');
  assert.match(link(m)!.attributes.class, /\bmin-h-target\b/);
  assert.ok(!announced(m), 'neither alert nor status');
});

test('nothing shows when there is no failure or the list cannot be read, and the board is drawn', async (t) => {
  const cases: [string, Answer][] = [
    ['no error', () => copies(null)],
    ['not found', () => json(404, { error: 'Not found' })],
    ['server failure', () => json(500, { error: 'Something went wrong.' })],
  ];
  for (const [name, answer] of cases) {
    await t.test(name, async (s) => {
      const m = await home(s, { answer });
      assert.ok(reads(m) > 0, 'it asked');
      assert.equal(shown(m), false);
      assert.ok(!link(m), 'no link');
      assert.ok(m.view().includes('Ready'), 'the board');
    });
  }
  await t.test('while the read waits', async (s) => {
    let drawn: Mounted | undefined;
    let whileLoading: string | undefined;
    // The answer is held a moment, and the screen is read just before it is given.
    const answer = () => new Promise<object>((done) => setTimeout(() => { whileLoading = drawn!.view(); done(copies(null)); }, 100));
    await home(s, { answer, drawn: (x) => { drawn = x; } });
    assert.ok(whileLoading!.includes('Ready'), 'the board was already drawn');
    assert.equal(whileLoading!.includes('Warning:'), false);
    assert.equal(whileLoading!.includes(LINK), false);
  });
});

test('a message about tasks reads again: the notice comes when a copy has failed and goes when one worked', async (t) => {
  const m = await home(t, { answer: () => copies(null) });
  await act(async () => openStream());
  assert.equal(shown(m), false);
  m.state.answer = () => copies(WHY);
  await message(m, 'tasks');
  assert.ok(m.view().includes(`Warning: ${WHY}`));
  m.state.answer = () => copies(null);
  await message(m, 'tasks');
  assert.equal(shown(m), false);
  assert.ok(!link(m), 'no link');
});

test('after a later read fails, the notice that was there stays', async (t) => {
  const m = await home(t);
  await act(async () => openStream());
  m.state.answer = () => json(500, { error: 'Something went wrong.' });
  await message(m, 'loops');
  assert.ok(m.view().includes(`Warning: ${WHY}`));
  assert.ok(link(m), 'the link stays');
});

test('with no project it is not drawn', async (t) => {
  const m = await home(t, { projects: 0 });
  assert.ok(m.view().includes('No project yet.'));
  assert.equal(shown(m), false);
  assert.equal(reads(m), 0);
});

test('drawn again after another screen, it reads again', async (t) => {
  const m = await home(t);
  assert.ok(shown(m));
  await act(async () => { await m.router.navigate('/other'); });
  await m.settle();
  m.state.answer = () => copies(null);
  const before = reads(m);
  await act(async () => { await m.router.navigate('/now'); });
  await until(() => reads(m) > before && !shown(m), 'read again and the notice gone');
  await m.settle();
});
