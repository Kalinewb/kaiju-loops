// The Loops screen on a sample project that stands still: the card says so, and Start does not claim that it is running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const STILL = words('loop_sample_still');
const entry = (name: string, o: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: 'p1', name, stage: 'maintained', setup_state: 'ready', state: 'stopped', engineers_max: 2, machine: 'Sample machine',
  reason: words('loop_stopped_ready'), ...o,
});

async function loops(t: TestContext, before: LoopEntry, after: LoopEntry) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  let now = before;
  m.net.on('GET /api/loops', () => ({ loops: [now] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('POST /api/loops/p1/start', () => {
    now = after;
    return new Response(JSON.stringify(after), { status: 200, headers: { 'x-change-id': 'c1' } });
  });
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return m;
}

test('the card of a sample project that stands still shows the sentence', async (t) => {
  const still = entry('Northwind Shop', { state: 'running', reason: STILL });
  const m = await loops(t, still, still);
  assert.ok(m.view().includes(STILL.plain));
});

test('after Start the message holds the name and the sentence with Undo, and never that it is running', async (t) => {
  const m = await loops(t, entry('Ledger API'), entry('Ledger API', { state: 'running', reason: STILL }));
  await press(byText(m.box, 'button', 'Start')); await m.settle();
  assert.ok(m.view().includes(`Ledger API: ${STILL.plain}`));
  assert.equal(m.view().includes('is running.'), false);
  await press(byText(m.box, 'button', 'Undo')); await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c1'));
});

test('a reply for a real project still says it is running', async (t) => {
  const m = await loops(t, entry('Notch'), entry('Notch', { state: 'running', reason: words('loop_running', { max: 2 }) }));
  await press(byText(m.box, 'button', 'Start')); await m.settle();
  assert.ok(m.view().includes('Notch is running.'));
});
