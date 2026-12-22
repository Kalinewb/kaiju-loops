// The sample data controls on Now: where the keyboard goes after a fill or a removal, and what Now says when it cannot
// tell whether the data is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import { page } from './helpers/web-page.ts';
import { until } from './helpers/settle.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { Page } = await import('../web/src/screens/Page.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const LINE = 'You are looking at sample data. It is made up.';
const UNKNOWN = 'VibMngr could not check whether this is sample data.';
const none = { tech: 'none', plain: 'None.' };
const now = (projects: number): NowAnswer => ({ projects, since: 0, cards: [], red: [], moves: [], figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 } });

/** The fake server's state: how many projects there are, whether sample data is one of them, and what may go wrong. */
interface World { projects: number; present: boolean; readFails?: boolean; refuse?: string }

async function home(t: TestContext, world: World) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.routes.set('GET /api/sample', () => (world.readFails ? json(500, { error: 'Something went wrong.' }) : { present: world.present, projects: world.present ? 1 : 0 }));
  m.net.routes.set(`GET /api/now?since=${new Date().setHours(0, 0, 0, 0)}`, () => now(world.projects));
  m.net.routes.set('DELETE /api/sample', () => {
    if (world.refuse) return json(403, { error: world.refuse });
    world.present = false; world.projects -= 1;
    return { projects: 1 };
  });
  m.net.routes.set('POST /api/sample', () => {
    if (world.refuse) return json(409, { error: world.refuse });
    world.present = true; world.projects += 1;
    return { projects: 1, tasks: 9 };
  });
  await act(async () => { setMe(m.net.me); refreshAll(); });
  await m.settle();
  return m;
}

const button = (m: Mounted, label: string) => byText(m.box, 'button', label);
const onHeading = (m: Mounted) => {
  const h1 = byText(m.box, 'h1', 'Now')!;
  assert.equal(h1.attributes.tabindex, '-1');
  assert.ok(page.activeElement === h1, 'the keyboard is on the heading');
};
const onRefusal = (m: Mounted, words: string) => {
  const alert = find(m.box, (n) => n.attributes.role === 'alert')!;
  assert.equal(alert.textContent, words);
  assert.equal(alert.attributes.tabindex, '-1');
  assert.ok(page.activeElement === alert, 'the keyboard is on the refusal');
};

test('a removal that leaves no project puts the keyboard on the heading, also once the empty home is drawn', async (t) => {
  const m = await home(t, { projects: 1, present: true });
  await press(button(m, 'Remove sample data'));
  onHeading(m);
  await until(() => m.view().includes('No project yet.'), 'the empty home');
  await m.settle();
  onHeading(m);
});

test('a removal that leaves another project keeps the keyboard on the heading, and the line goes', async (t) => {
  const m = await home(t, { projects: 2, present: true });
  await press(button(m, 'Remove sample data'));
  await until(() => !m.view().includes(LINE), 'the line gone');
  await m.settle();
  assert.equal(m.view().includes('No project yet.'), false);
  onHeading(m);
});

test('a fill puts the keyboard on the heading, also once the board is drawn', async (t) => {
  const m = await home(t, { projects: 0, present: false });
  await press(button(m, 'Fill with sample data'));
  onHeading(m);
  await until(() => m.view().includes(LINE), 'the sample board');
  await m.settle();
  assert.equal(m.view().includes('No project yet.'), false);
  onHeading(m);
});

test('a refused removal focuses the refusal line', async (t) => {
  const words = 'Only you can remove sample data. Nothing was changed.';
  const m = await home(t, { projects: 1, present: true, refuse: words });
  await press(button(m, 'Remove sample data'));
  await m.settle();
  onRefusal(m, words);
});

test('a refused fill focuses the refusal line', async (t) => {
  const words = 'Sample data is already there, so nothing was added.';
  const m = await home(t, { projects: 0, present: false, refuse: words });
  await press(button(m, 'Fill with sample data'));
  await m.settle();
  onRefusal(m, words);
});

for (const present of [true, false]) {
  test(`a failed first read says so, and Check again ${present ? 'shows the usual line' : 'shows nothing'}`, async (t) => {
    const world: World = { projects: 1, present, readFails: true };
    const m = await home(t, world);
    assert.ok(m.view().includes(UNKNOWN));
    assert.equal(m.view().includes('Remove sample data'), false);
    assert.ok(!find(m.box, (n) => n.attributes.role === 'alert' || n.attributes.role === 'status'), 'a calm line');
    const again = button(m, 'Check again')!;
    assert.equal(again.attributes['data-variant'], 'plain');
    assert.match(again.attributes.class, /\bmin-h-target\b/);
    world.readFails = false;
    await press(again);
    await m.settle();
    assert.equal(m.view().includes(UNKNOWN), false);
    assert.equal(m.view().includes(LINE), present);
    assert.equal(Boolean(button(m, 'Remove sample data')), present);
  });
}

test('a failed later read keeps what was read before', async (t) => {
  const world: World = { projects: 1, present: true };
  const m = await home(t, world);
  world.readFails = true;
  const reads = () => m.net.sent.filter((s) => s.path === '/api/sample').length;
  const before = reads();
  await act(async () => { refreshAll(); });
  await m.settle();
  assert.ok(reads() > before, 'it read again');
  assert.ok(m.view().includes(LINE));
  assert.equal(m.view().includes(UNKNOWN), false);
});

test('a screen that gives no headingRef has a heading with no tabindex', async (t) => {
  const m = await mount(t, () => createElement(Page, { title: 'Plan', children: null }));
  assert.equal('tabindex' in byText(m.box, 'h1', 'Plan')!.attributes, false);
});
