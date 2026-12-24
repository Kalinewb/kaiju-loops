// Loops, "Where the loops run.": a machine that cannot keep the AI inside the project folder says so on its row, plain
// first in Simple and technical first in Advanced. A machine without limits says nothing of the kind.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';
import { words } from '../shared/words.ts';

const { Machines } = await import('../web/src/screens/loops/Machines.tsx');

const TECH = 'no sandbox (bubblewrap is missing): builds are refused';
const LIMITS = words('machine_sandbox_refuses', { tech: TECH });
const machine = (o: Partial<MachineEntry>): MachineEntry => ({ id: 'm1', name: 'Server', state: 'ready', status: words('machine_ready'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 1, testSlots: 1, ...o });

async function screen(t: TestContext, mode: 'simple' | 'advanced', machines: MachineEntry[]) {
  const me = { user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Machines), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/machines', () => ({ machines }));
  await m.settle();
  // The first load left before the answer was set up.
  await press(byText(m.box as Node_, 'button', 'Try again')); await m.settle();
  return m;
}

test('Simple shows the plain sentence and keeps the technical one until asked', async (t) => {
  const m = await screen(t, 'simple', [machine({ limits: LIMITS })]);
  assert.ok(m.view().includes(LIMITS.plain));
  assert.equal(m.view().includes(TECH), false);
  // The status has its own button first; the limits' button is the one after it.
  const buttons = (m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent === 'Show technical detail');
  assert.equal(buttons.length, 2);
  await press(buttons[1]); await m.settle();
  assert.ok(m.view().includes(TECH));
});

test('Advanced shows the technical sentence first', async (t) => {
  const m = await screen(t, 'advanced', [machine({ limits: LIMITS })]);
  assert.ok(m.view().includes(TECH));
  assert.equal(m.view().includes(LIMITS.plain), false);
  assert.ok(byText(m.box as Node_, 'button', 'Show plain wording'));
});

test('a machine without limits shows neither', async (t) => {
  const m = await screen(t, 'simple', [machine({})]);
  assert.match(m.view(), /Ready for work\./);
  assert.doesNotMatch(m.view(), /inside the project folder|no sandbox/);
});
