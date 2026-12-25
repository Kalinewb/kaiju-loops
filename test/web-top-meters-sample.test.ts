// Made-up usage figures say they are samples, and never drive the used-up sentence or the Loop page's goal line.
process.env.TZ = 'UTC';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Meter, MetersAnswer } from '../shared/meters.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { goalLine } = await import('../web/src/screens/loop/LoopSettings.tsx');

const DAY = 86_400_000;
const meter = (usedPct: number, sample: boolean): Meter => ({ usedPct, resetsAt: Date.now() + 3 * DAY, ...(sample && { sample: true as const }) });
const header = (m: Mounted) => find(m.box, (n) => n.nodeName === 'HEADER')!;
const times = (text: string, part: string) => text.split(part).length - 1;

async function top(t: TestContext, meters: MetersAnswer) {
  const m = await mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }));
  m.net.on('GET /api/meters', () => meters);
  await act(async () => markStale());
  await m.settle();
  return header(m).textContent;
}

test('with both meters made up, the header says so once and still shows both figures', async (t) => {
  const text = await top(t, { week: meter(66, true), fiveHour: meter(42, true) });
  assert.equal(times(text, 'Sample figures, not your own use.'), 1);
  assert.ok(text.includes('Week 66%'));
  assert.ok(text.includes('5-hour 42%'));
});

test('when only the 5-hour meter is made up, the line names it', async (t) => {
  const text = await top(t, { week: meter(66, false), fiveHour: meter(42, true) });
  assert.equal(times(text, '5-hour is a sample figure, not your own use.'), 1);
  assert.equal(text.includes('Sample figures'), false);
});

test('when only the week meter is made up, the line names it', async (t) => {
  const text = await top(t, { week: meter(66, true), fiveHour: meter(42, false) });
  assert.equal(times(text, 'Week is a sample figure, not your own use.'), 1);
});

test('when the only meter shown is made up, the line speaks of sample figures', async (t) => {
  const text = await top(t, { week: null, fiveHour: meter(42, true) });
  assert.equal(times(text, 'Sample figures, not your own use.'), 1);
});

test('with real figures the header never says sample', async (t) => {
  const text = await top(t, { week: meter(66, false), fiveHour: meter(42, false) });
  assert.ok(text.includes('Week 66%'));
  assert.equal(/sample/i.test(text), false);
});

test('a made-up week at 100% is not called used up', async (t) => {
  const text = await top(t, { week: meter(100, true), fiveHour: null });
  assert.ok(text.includes('Week 100%'));
  assert.equal(text.includes('used up'), false);
});

test('a real week at 100% is still called used up', async (t) => {
  const text = await top(t, { week: meter(100, false), fiveHour: null });
  assert.ok(text.includes('The week is used up.'));
});

test('on the Loop page a made-up week leaves the goal line without a reset', async (t) => {
  const values = { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 };
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen)) }], { initialEntries: ['/loop/p1/settings'] });
  const m = await mount(t, () => createElement(Later));
  let reads = 0;
  m.net.on('GET /api/loops/p1/settings', () => ({ values, choices: { presets: [{ value: 'small', label: 'Small team' }] } }));
  m.net.on('GET /api/meters', () => { reads++; return { week: meter(40, true), fiveHour: null }; });
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/approvals', () => ({ approvals: ['high_risk'] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  assert.ok(reads > 0, 'the meters were read');
  const line = find(m.box, (n: Node_) => n.attributes['aria-live'] === 'polite' && n.textContent.includes('At this pace'))!;
  assert.equal(line.textContent.trim(), goalLine('steady', null, Date.now()));
});
