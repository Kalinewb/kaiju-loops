// Loops, "Where the loops run.": a computer that cannot clear away the files of finished tries says so on its row.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';
import { words } from '../shared/words.ts';

const { MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');

const said = words('machine_leftovers', { count: 2, attempts: 'N/N-1-a1, N/N-2-a1' });
const machine = (o: Partial<MachineEntry>): MachineEntry => ({ id: 'm1', name: 'Server', state: 'ready', status: words('machine_ready'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 1, testSlots: 1, ...o });

async function screen(t: TestContext, mode: 'simple' | 'advanced', machines: MachineEntry[]) {
  const router = createMemoryRouter([{ path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router })), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines }));
  await act(async () => { await router.navigate('/loops/machines'); });
  await m.settle();
  return m;
}

for (const [mode, first, button, other] of [
  ['simple', said.plain, 'Show technical detail', said.tech],
  ['advanced', said.tech, 'Show plain wording', said.plain],
] as const) {
  const buttons = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === button);

  test(`${mode}: the row shows one wording, and the other on request`, async (t) => {
    const m = await screen(t, mode, [machine({ leftovers: said })]);
    assert.ok(m.view().includes(first), m.view());
    assert.ok(!m.view().includes(other));
    // The first such button on the row is the status's, the second is this one's.
    assert.equal(buttons(m.box as Node_).length, 2);
    await press(buttons(m.box as Node_)[1]); await m.settle();
    assert.ok(m.view().includes(other), m.view());
  });

  test(`${mode}: a computer with nothing left over shows neither wording`, async (t) => {
    const m = await screen(t, mode, [machine({})]);
    assert.ok(!m.view().includes(said.plain) && !m.view().includes(said.tech));
    assert.equal(buttons(m.box as Node_).length, 1);
  });
}
