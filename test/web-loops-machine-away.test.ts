// The Loops screen reads the loops again when a machine changes, so a card says the computer is away without a reload.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createElement, eventSources, mount } from './helpers/web-harness.ts';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');

const loop = (reason: LoopEntry['reason']): LoopEntry => ({
  project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason,
});

test('a machines message reads the loops again and the card shows the new reason', async (t) => {
  let list = [loop(words('loop_running', { max: 2 }))];
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on('GET /api/loops', () => ({ loops: list }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  await act(async () => { await router.navigate('/loops'); });
  await act(async () => { openStream(); });
  await m.settle();
  assert.match(m.view(), /Running with up to 2 engineers\./);
  const reads = () => m.net.sent.filter((s) => s.path === '/api/loops').length;
  const before = reads();

  const away = words('loop_machine_away', { machineName: 'Laptop', since: '14:20' });
  list = [loop(away)];
  await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'machines' }) }); });
  // The list is read again a moment after the message, not at once.
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  await m.settle();
  assert.equal(reads(), before + 1);
  assert.ok(m.view().includes(away.plain), m.view());
  assert.equal(m.view().includes('Running with up to 2 engineers.'), false);
});
