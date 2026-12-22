// The Loop page's goal line follows the week's reset while the page is open: when the reset passes, the meters are read again.
process.env.TZ = 'UTC';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { goalLine } = await import('../web/src/screens/loop/LoopSettings.tsx');

const URL = '/api/loops/p1/settings';
const values = { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 };
const choices = { presets: [{ value: 'small', label: 'Small team' }] };

async function loop(t: TestContext, meters: () => object) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on(`GET ${URL}`, () => ({ values, choices }));
  m.net.on('GET /api/meters', meters);
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/approvals', () => ({ approvals: ['high_risk'] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m;
}
const line = (box: Node_) => find(box, (n) => n.attributes['aria-live'] === 'polite' && n.textContent.includes('At this pace'))!;
const wait = async (m: { settle: () => Promise<unknown> }, ms: number) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); await m.settle(); };
const until = async (m: { settle: () => Promise<unknown> }, cond: () => boolean, maxMs = 6000) => { const end = Date.now() + maxMs; while (!cond() && Date.now() < end) { await act(async () => { await new Promise((r) => setTimeout(r, 50)); }); await m.settle(); } };
const DAY = 86_400_000;

test('when the week resets while the page is open, the meters are read again and the line names the new reset', async (t) => {
  let calls = 0;
  let first = 0;
  let second = 0;
  const m = await loop(t, () => {
    calls++;
    if (calls === 1) { first = Date.now() + 2000; return { week: { usedPct: 40, resetsAt: first }, fiveHour: null }; }
    second = second || Date.now() + 3 * DAY;
    return { week: { usedPct: 3, resetsAt: second }, fiveHour: null };
  });
  assert.equal(line(m.box).textContent.trim(), goalLine('steady', first, first - 1900));
  assert.ok(line(m.box).textContent.includes(' on '));
  const before = calls;
  await until(m, () => calls > before);
  assert.ok(calls > before);
  assert.equal(line(m.box).textContent.trim(), goalLine('steady', second, Date.now()));
});

test('when the server keeps answering the same past reset, the line stops naming it', async (t) => {
  const t0 = Date.now() + 2000;
  const m = await loop(t, () => ({ week: { usedPct: 50, resetsAt: t0 }, fiveHour: null }));
  assert.ok(line(m.box).textContent.includes(' on '));
  await until(m, () => line(m.box).textContent.trim() === 'At this pace the week lasts until it resets.');
  assert.equal(line(m.box).textContent.trim(), 'At this pace the week lasts until it resets.');
});

test('a reset 30 days away makes no further read soon', async (t) => {
  let calls = 0;
  const m = await loop(t, () => { calls++; return { week: { usedPct: 10, resetsAt: Date.now() + 30 * DAY }, fiveHour: null }; });
  const before = calls;
  await wait(m, 300);
  assert.equal(calls, before);
});
