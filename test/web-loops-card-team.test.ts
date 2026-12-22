// The Loops card names its team: preset, goal and engineers on one muted line, left out when there is nothing to say.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import { createElement, mount } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');

const READY = { code: 'loop_stopped_ready', tech: 'stopped · setup complete', plain: 'Stopped: ready to start.' };
const entry = (o: Partial<LoopEntry>): LoopEntry => ({
  project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'stopped', engineers_max: 2, machine: 'Laptop', reason: READY, ...o,
});

async function show(t: TestContext, l: LoopEntry) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(RouterProvider, { router }), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [l] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return m.view();
}

test('preset, goal and engineers are joined on one line', async (t) => {
  const view = await show(t, entry({ preset: 'Product team', goal: 'Stay steady', engineers_max: 6 }));
  assert.ok(view.includes('Product team · Stay steady · 6 engineers'));
  assert.ok(view.includes('In development · Runs on Laptop'));
});

test('one engineer is singular', async (t) => {
  assert.ok((await show(t, entry({ preset: 'Product team', goal: 'Stay steady', engineers_max: 1 }))).includes('Product team · Stay steady · 1 engineer'));
});

test('no preset, no goal and no engineers: no team line, the stage line stays', async (t) => {
  const view = await show(t, entry({ preset: null, engineers_max: 0 }));
  assert.equal(/engineer/.test(view), false);
  assert.ok(view.includes('In development · Runs on Laptop'));
});
