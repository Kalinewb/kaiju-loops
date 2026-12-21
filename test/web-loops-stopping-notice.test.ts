// Stop on the Loops screen: the notice follows the loop's state in the server's reply. A loop that is only stopping is
// not called stopped, and Undo is offered either way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const RUNNING = w('loop_running', 'running · 2 engineers', 'Running: 2 engineers are at work.');
const entry = (o: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: RUNNING, ...o,
});

async function running(t: TestContext, reply: LoopEntry) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [entry()] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('POST /api/loops/p1/stop', () => new Response(JSON.stringify(reply), { status: 200, headers: { 'x-change-id': 'c1' } }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  await press(byText(m.box as Node_, 'button', 'Stop')); await m.settle();
  return m;
}

test('a Stop answered with stopping says it is stopping, not stopped, and offers Undo', async (t) => {
  const m = await running(t, entry({ state: 'stopping', reason: w('loop_stopping', 'stopping · finishing started tasks', 'Stopping: finishing what it has started.') }));
  assert.match(m.view(), /Notch is stopping\. It finishes what it has started\./);
  assert.equal(m.view().includes('is stopped.'), false);
  assert.ok(byText(m.box as Node_, 'button', 'Undo'));
});

test('a Stop answered with stopped still says it is stopped, with Undo', async (t) => {
  const m = await running(t, entry({ state: 'stopped' }));
  assert.match(m.view(), /Notch is stopped\./);
  assert.equal(m.view().includes('is stopping'), false);
  assert.ok(byText(m.box as Node_, 'button', 'Undo'));
});
