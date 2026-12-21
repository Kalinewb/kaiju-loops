// The Ask answer names each task's project when its group covers every project (projectName null), and stays quiet
// when the group already has its own project name. UX: Recognition over recall, Mental Model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { Mode } from '../shared/api.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const board: NowAnswer = {
  projects: 2, since: 0, cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 2, idle: w('none', 'None.'), tests: { count: 0, cause: w('-', '-') }, slot: { count: 0, cause: w('-', '-') }, mergedToday: 0 },
};
const task = (id: string, title: string, projectName: string) => ({ id, title, projectName, at: 1 });
const failed = (projectName: string | null): AskAnswer => ({
  q: 'failed', lead: w('2 tries failed', '2 tries failed today.'),
  groups: [{ text: w('checks_failed', 'Tests'), projectName, count: 2, taskCount: 2, tasks: [task('N-7', 'Slow export', 'Notch'), task('K-2', 'Login page', 'Kaiju')] }],
});

async function open(t: TestContext, answer: AskAnswer, mode: Mode, saved?: Record<string, string>) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(NowScreen) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }), { saved });
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on(`GET /api/ask?q=failed&since=${midnight()}`, () => answer);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  await press(byText(m.box, 'button', 'Failed today')); await m.settle();
  return m;
}

test('Simple: each task shows its own project when the group covers all projects', async (t) => {
  const m = await open(t, failed(null), 'simple');
  const v = m.view();
  assert.match(v, /Slow export · Notch/); assert.match(v, /Login page · Kaiju/);
  assert.match(v, /All projects/, 'the group line stays');
});

test('Advanced: ids and each task\'s project', async (t) => {
  const m = await open(t, failed(null), 'advanced');
  assert.match(m.view(), /N-7 · Slow export · Notch/); assert.match(m.view(), /K-2 · Login page · Kaiju/);
});

test('E-ink: every listed title carries its project', async (t) => {
  const many: AskAnswer = { ...failed(null) };
  many.groups[0].tasks = Array.from({ length: 7 }, (_, i) => task(`N-${i}`, `Task ${i}`, i % 2 ? 'Kaiju' : 'Notch'));
  many.groups[0].taskCount = 7;
  const m = await open(t, many, 'simple', { 'vibmngr-appearance': 'eink' });
  const seen = (i: number) => new RegExp(`Task ${i} · ${i % 2 ? 'Kaiju' : 'Notch'}`).test(m.view());
  for (let i = 0; i < 5; i++) assert.ok(seen(i), `Task ${i}`);
  await press(byText(m.box, 'button', 'Next page'));
  for (let i = 5; i < 7; i++) assert.ok(seen(i), `Task ${i} on the next page`);
});

test('a group with its own project does not repeat it on its tasks', async (t) => {
  const m = await open(t, failed('Notch'), 'simple');
  const v = m.view();
  assert.doesNotMatch(v, /Slow export · Notch/); assert.doesNotMatch(v, /Login page · Kaiju/);
  assert.match(v, /Slow export/); assert.match(v, /Notch/);
});
