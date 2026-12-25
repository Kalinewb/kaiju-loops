// Loops, "Where the loops run.": the detail buttons on a computer's row have names that can be told apart, and a
// computer that may work without a sandbox does not say that its work is refused.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';
import { words } from '../shared/words.ts';
import { sandboxStatus } from '../runner/sandbox.ts';

const { Machines } = await import('../web/src/screens/loops/Machines.tsx');

const machine = (id: string, name: string): MachineEntry => ({
  id, name, state: 'ready', status: words('machine_ready'), detail: null, runs: [], lastSeenAt: 1, engineerSlots: 1, testSlots: 1,
  limits: words('machine_sandbox_refuses', { tech: 'no sandbox' }),
  outdated: words('machine_outdated', { version: '0.1.0+a', mark: 'b' }),
});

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

const wording = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && /^(Show|Hide) (technical detail|plain wording)$/.test(n.textContent));
const nameOf = (n: Node_) => n.attributes['aria-label'] ?? n.textContent;

function checkNames(buttons: Node_[], computer: string) {
  for (const b of buttons) {
    assert.ok(nameOf(b).startsWith(`${b.textContent}: `), nameOf(b));
    assert.ok(nameOf(b).includes(computer), nameOf(b));
  }
}

test('the three buttons of a row have three names, and two computers share none', async (t) => {
  const m = await screen(t, 'simple', [machine('m1', 'Laptop'), machine('m2', 'Server')]);
  const buttons = wording(m.box as Node_);
  assert.equal(buttons.length, 6);
  assert.ok(buttons.every((b) => b.textContent === 'Show technical detail'));
  checkNames(buttons.slice(0, 3), 'Laptop');
  checkNames(buttons.slice(3), 'Server');
  assert.equal(new Set(buttons.map(nameOf)).size, 6);
});

for (const [mode, before, after] of [['simple', 'Show technical detail', 'Hide technical detail'], ['advanced', 'Show plain wording', 'Hide plain wording']] as const) {
  test(`the name follows the visible words in ${mode} mode`, async (t) => {
    const m = await screen(t, mode, [machine('m1', 'Laptop')]);
    assert.deepEqual(wording(m.box as Node_).map((b) => b.textContent), [before, before, before]);
    checkNames(wording(m.box as Node_), 'Laptop');
    for (let i = 0; i < 3; i++) { await press(wording(m.box as Node_)[i]); await m.settle(); }
    assert.deepEqual(wording(m.box as Node_).map((b) => b.textContent), [after, after, after]);
    checkNames(wording(m.box as Node_), 'Laptop');
  });
}

test('a computer that may work without a sandbox does not say that anything is refused', () => {
  const none = { platform: 'linux', available: () => false } as const;
  const allowed = sandboxStatus({ ...none, allowUnsandboxed: true });
  assert.doesNotMatch(allowed.tech, /refused/);
  assert.doesNotMatch(allowed.plain, /refused/);
  assert.match(allowed.tech, /^no sandbox \(.+\): allowed by the owner, processes start directly$/);
  assert.equal(allowed.plain, sandboxStatus({ platform: 'darwin' }).plain);
  const refusing = sandboxStatus(none);
  assert.match(refusing.tech, /are refused/);
  assert.match(refusing.plain, /is refused/);
});
