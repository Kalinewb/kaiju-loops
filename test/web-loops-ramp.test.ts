// The Loops card says why the engineer count is what it is while a loop is still adding engineers, and says nothing otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { act } from 'react';
import { createElement, mount } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');

const RUNNING = { code: 'loop_running', tech: 'running · 4 engineers', plain: 'Running with up to 4 engineers.' };
const PLAIN = 'For now 2 of 4 engineers may work. One more is added every 10 minutes; the next at 14:20.';
const entry = (o: Partial<LoopEntry>): LoopEntry => ({
  project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 4, machine: 'Laptop', reason: RUNNING, ...o,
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

test('a card with a ramp shows the plain sentence', async (t) => {
  const view = await show(t, entry({ ramp: { code: 'ramp_growing', tech: 'ramp: 2/4 engineers, +1 every 10 min (next 14:20)', plain: PLAIN } }));
  assert.ok(view.includes(PLAIN));
  assert.equal(view.includes('ramp: 2/4'), false, 'the technical wording is not first in Simple');
});

test('a card without a ramp shows none', async (t) => {
  const view = await show(t, entry({}));
  assert.equal(view.includes('For now'), false);
  assert.ok(view.includes('Running with up to 4 engineers.'));
});
