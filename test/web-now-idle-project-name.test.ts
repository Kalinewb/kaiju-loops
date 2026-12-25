// Now's idle line with its project in front: Simple shows the name, Advanced the key, and a name is only ever text.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowFigures } from '../shared/now-status.ts';
import type { Mode } from '../shared/api.ts';

const { Figures } = await import('../web/src/screens/now/Status.tsx');

const figures: NowFigures = {
  atWork: 0, engineers: 2, idle: { tech: 'machine asleep', plain: 'Waits for the computer "Laptop".' },
  idleProject: { tech: 'M', plain: '<b>Mill</b> & Sons' },
  tests: { count: 0, cause: { tech: '', plain: '' } }, slot: { count: 0, cause: { tech: '', plain: '' } }, mergedToday: 0,
};

async function shown(t: TestContext, mode: Mode, f: NowFigures) {
  const m = await mount(t, () => createElement(Figures, { figures: f }), { me: null });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return m;
}

test('Simple shows the name in front of the reason', async (t) => {
  const m = await shown(t, 'simple', figures);
  assert.ok(m.box.textContent.includes('<b>Mill</b> & Sons: Waits for the computer "Laptop".'), m.box.textContent);
  assert.ok(!m.box.textContent.includes('M: '), m.box.textContent);
  // The name's markup is characters, not an element.
  assert.equal((m.box.all() as Node_[]).filter((n) => n.nodeName === 'B').length, 0);
});

test('Advanced shows the key in front of the reason', async (t) => {
  const m = await shown(t, 'advanced', figures);
  assert.ok(m.box.textContent.includes('M: machine asleep'), m.box.textContent);
  assert.ok(!m.box.textContent.includes('Mill'), m.box.textContent);
});

test('without a project the line reads as before', async (t) => {
  const { idleProject: _, ...alone } = figures;
  const m = await shown(t, 'simple', alone);
  assert.ok(m.box.textContent.includes('0 of 2Waits for the computer "Laptop".'), m.box.textContent);
});
