// The four pace modes on the Loop page: their cards, one PATCH with the goal, and the line under the settings for each.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { goalLine } = await import('../web/src/screens/loop/LoopSettings.tsx');

const URL = '/api/loops/p1/settings';
const ANSWER = {
  values: { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 },
  choices: { presets: [{ value: 'small', label: 'Small team' }, { value: 'big', label: 'Big team' }] },
};

async function loop(t: TestContext, o: { failFirst?: boolean } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/settings'] });
  const m = await mount(t, () => createElement(Later));
  let failed = !o.failFirst;
  m.net.on(`GET ${URL}`, () => { if (!failed) { failed = true; return json(500, { error: 'The loop settings could not be read.' }); } return ANSWER; });
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof loop>>;
const patches = (m: M) => m.net.sent.filter((s) => s.method === 'PATCH' && s.path === URL);
const radio = (m: M, value: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value);

test('the four pace cards show beside "Finish fast" and "Stay steady"', async (t) => {
  const m = await loop(t);
  await press(byText(m.box, 'button', 'Show all'));
  const view = m.view();
  for (const s of ['Finish fast', 'Stay steady', 'Use each 5-hour limit', 'Make the week last', 'Leave room for me', 'Full speed']) assert.ok(view.includes(s), s);
});

test('choosing "Make the week last" sends one PATCH with only the goal and offers Undo', async (t) => {
  const m = await loop(t);
  m.net.on(`PATCH ${URL}`, () => new Response(JSON.stringify({ ...ANSWER, values: { ...ANSWER.values, goal: 'week' } }), { status: 200, headers: { 'x-change-id': 'c1' } }));
  await press(byText(m.box, 'button', 'Show all'));
  await choose(radio(m, 'week'));
  await m.settle();
  assert.equal(patches(m).length, 1);
  assert.deepEqual(patches(m)[0].body, { goal: 'week' });
  assert.ok(byText(m.box, 'button', 'Undo'));
});

test('the goal line: full says what fast says, week what steady says, half and five_hour their own', () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const reset = now + 3 * 24 * 3600 * 1000;
  assert.equal(goalLine('full', reset, now), goalLine('fast', reset, now));
  assert.equal(goalLine('week', reset, now), goalLine('steady', reset, now));
  assert.equal(goalLine('week', null, now), goalLine('steady', null, now));
  assert.match(goalLine('half', reset, now), /half/);
  assert.match(goalLine('five_hour', reset, now), /5-hour/);
});
