// The Loop page draws one line under the settings that follows the stored goal and, for 'steady', names when the week resets.
process.env.TZ = 'UTC';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { choose, createElement, find, json, mount, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const URL = '/api/loops/p1/settings';
const values = (goal: string) => ({ preset_id: 'small', goal, finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 });
const choices = { presets: [{ value: 'small', label: 'Small team' }] };
const STEADY = 'At this pace the week lasts until it resets';
const FAST = "At this pace the week's limit is reached before it resets. The loops then wait.";

async function loop(t: TestContext, o: { goal: string; meters?: unknown }) {
  let goal = o.goal;
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen)) }], { initialEntries: ['/loop/p1/settings'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on(`GET ${URL}`, () => ({ values: values(goal), choices }));
  m.net.on(`PATCH ${URL}`, (b: any) => { goal = b.goal; return new Response(JSON.stringify({ values: values(goal), choices }), { status: 200, headers: { 'x-change-id': 'c1' } }); });
  if (o.meters === 'fail') m.net.on('GET /api/meters', () => json(500, { error: 'no' }));
  else if (o.meters) m.net.on('GET /api/meters', () => o.meters as object);
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m;
}
const line = (box: Node_) => find(box, (n) => n.attributes['aria-live'] === 'polite' && n.textContent.includes('At this pace'))!;
const MONDAY = Date.UTC(2026, 11, 28, 15, 0);
const WEEK = { week: { usedPct: 40, resetsAt: MONDAY }, fiveHour: null };

test("'steady' with a week reset on Monday 15:00 names the day and time", async (t) => {
  const m = await loop(t, { goal: 'steady', meters: WEEK });
  assert.equal(line(m.box).textContent.trim(), 'At this pace the week lasts until it resets on Monday 15:00.');
});

test("'steady' without meters, or with a failed read, shows the short sentence and no error", async (t) => {
  for (const meters of [undefined, 'fail', { week: null, fiveHour: null }, { week: { usedPct: 1, resetsAt: null }, fiveHour: null }]) {
    const m = await loop(t, { goal: 'steady', meters });
    assert.equal(line(m.box).textContent.trim(), `${STEADY}.`);
    assert.equal(m.view().includes('could not'), false);
  }
});

test("'fast' shows the fast sentence and no time", async (t) => {
  const m = await loop(t, { goal: 'fast', meters: WEEK });
  const text = line(m.box).textContent.trim();
  assert.equal(text, FAST);
  assert.equal(/\d\d:\d\d/.test(text), false);
});

test('after the goal changes and the settings are read again, the line changes with it, inside a polite live region', async (t) => {
  const m = await loop(t, { goal: 'steady', meters: WEEK });
  assert.ok(line(m.box).textContent.includes('Monday 15:00'));
  const radio = find(m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === 'fast');
  await choose(radio);
  await m.settle();
  assert.equal(line(m.box).textContent.trim(), FAST);
  assert.equal(line(m.box).attributes['aria-live'], 'polite');
});
