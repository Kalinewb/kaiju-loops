// The line on Now while sample data is there: when it shows, removing the sample data, and a refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { page } from './helpers/web-page.ts';
import { until } from './helpers/settle.ts';
import { assertBefore } from './helpers/text-order.ts';
import type { Mode } from '../shared/api.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const LINE = 'You are looking at sample data. It is made up.';
const COMMAND = 'node server/cli.ts sample --remove';
const none = { tech: 'none', plain: 'None.' };
const now = (projects: number): NowAnswer => ({ projects, since: 0, cards: [], red: [], moves: [], figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 } });

type Answer = () => Response | object | Promise<Response | object>;

/**
 * Draws Now with one project. GET /api/sample answers `sample`, or says `present`. DELETE answers `remove`, or takes the
 * sample data away, after which there is no project.
 */
async function home(t: TestContext, o: { mode?: Mode; present?: boolean; sample?: Answer; remove?: Answer; drawn?: (m: Mounted) => void } = {}) {
  let present = o.present ?? true;
  let projects = 1;
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const mode = o.mode ?? 'simple';
  const m = await mount(t, () => createElement(RouterProvider, { router }), { me: { user: { id: 'u', name: 'O' }, mode, setup: 'guided' } });
  m.net.routes.set('GET /api/sample', o.sample ?? (() => ({ present, projects: present ? 1 : 0 })));
  m.net.routes.set(`GET /api/now?since=${new Date().setHours(0, 0, 0, 0)}`, () => now(projects));
  m.net.routes.set('DELETE /api/sample', o.remove ?? (() => { present = false; projects = 0; return { projects: 1 }; }));
  o.drawn?.(m);
  await act(async () => { setMe(m.net.me); refreshAll(); });
  await m.settle();
  return m;
}
type Home = Mounted;
const deletes = (m: Home) => m.net.sent.filter((s) => s.method === 'DELETE' && s.path === '/api/sample').length;
const nowReads = (m: Home) => m.net.sent.filter((s) => s.method === 'GET' && s.path.startsWith('/api/now?')).length;
const button = (m: Home) => find(m.box, (n) => n.nodeName === 'BUTTON' && /(Remove|Removing) sample data/.test(n.textContent));
const alertOf = (m: Home) => find(m.box, (n) => n.attributes.role === 'alert');

test('with no sample data nothing shows', async (t) => {
  const m = await home(t, { present: false });
  assert.ok(m.net.sent.some((s) => s.path === '/api/sample'), 'it asked');
  assert.equal(m.view().includes(LINE), false);
  assert.ok(!button(m), 'no button');
});

test('while the answer is loading nothing shows', async (t) => {
  let shown: Mounted | undefined;
  let whileLoading: string | undefined;
  // The answer is held a moment, and the screen is read just before it is given.
  const sample = () => new Promise<object>((done) => setTimeout(() => { whileLoading = shown!.view(); done({ present: true, projects: 1 }); }, 100));
  const m = await home(t, { sample, drawn: (x) => { shown = x; } });
  assert.ok(whileLoading!.includes('Ready'), 'the board was already drawn');
  assert.equal(whileLoading!.includes(LINE), false);
  assert.equal(whileLoading!.includes('Remove sample data'), false);
  assert.ok(m.view().includes(LINE), 'the line shows once answered');
});

test('with sample data it shows the line and a plain button above the board', async (t) => {
  const m = await home(t);
  assertBefore(m.view(), LINE, 'Remove sample data');
  assertBefore(m.view(), 'Remove sample data', 'Ready');
  assert.equal(button(m)!.attributes['data-variant'], 'plain');
  assert.match(button(m)!.attributes.class, /\bmin-h-target\b/);
});

test('pressing it sends one DELETE, stays off while it works, and Now is read again', async (t) => {
  let finish: (r: object) => void = () => {};
  let gone = false;
  const m = await home(t, {
    sample: () => ({ present: !gone, projects: gone ? 0 : 1 }),
    remove: () => new Promise<object>((done) => { finish = done; }),
  });
  const before = nowReads(m);
  const b = button(m)!;
  await press(b);
  await press(b);
  assert.equal(deletes(m), 1);
  assert.equal(props(b).disabled, true);
  assert.equal(nowReads(m), before);
  gone = true;
  await act(async () => finish({ projects: 1 }));
  // The lists are read again a moment after the change (lib/api.ts), so wait for it.
  await until(() => nowReads(m) > before && !m.view().includes(LINE), 'Now read again and the line gone');
  await m.settle();
  assert.equal(deletes(m), 1);
});

test('after removing, the empty home comes back', async (t) => {
  const m = await home(t);
  await press(button(m));
  await until(() => m.view().includes('No project yet.'), 'the empty home');
  await m.settle();
  assert.equal(m.view().includes(LINE), false);
  assert.ok(!alertOf(m), 'no refusal');
});

test('a refusal shows its own words in an alert that takes focus, and the button works again', async (t) => {
  const words = 'Only you, or a full access token, can add or remove sample data. Nothing was changed.';
  const m = await home(t, { remove: () => json(403, { error: words }) });
  await press(button(m));
  await m.settle();
  assert.equal(alertOf(m)!.textContent, words);
  assert.ok(page.activeElement === alertOf(m), 'the alert takes focus');
  assert.equal(props(button(m)!).disabled, false);
  assert.ok(m.view().includes(LINE), 'the line stays');
});

test('Simple hides the command and Advanced shows it', async (t) => {
  await t.test('Simple', async (s) => { assert.equal((await home(s)).view().includes(COMMAND), false); });
  await t.test('Advanced', async (s) => { assert.ok((await home(s, { mode: 'advanced' })).view().includes(COMMAND)); });
});
