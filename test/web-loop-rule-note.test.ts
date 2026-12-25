// A rule the Build loop does not go by says so in its own row, in the wording of the mode; its buttons work as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, dialogs, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { words } = await import('../shared/words.ts');

const NOTE = words('rule_other_loop', { person: 'Maintainer', loop: 'Look after' });
const rule = (id: string, sort: number, labelPlain: string) =>
  ({ id, sort, match: {}, personId: 'p-eng', tier: null, thenPersonId: null, labelPlain, labelTech: `${id} tech` });
const RULES = [rule('r1', 1, 'Repairs → Maintainer'), rule('r2', 2, 'Wording → Engineer')];
const URL = '/api/projects/p1/rules';

async function page(t: TestContext, mode: 'simple' | 'advanced') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(LoopTeamScreen) }], { initialEntries: ['/loop/p1/team'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on(`GET ${URL}`, () => ({ rules: [{ ...RULES[0], note: NOTE }, RULES[1]] }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [{ id: 'p-eng', name: 'Engineer' }], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  const button = (label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label)!;
  return { ...m, button };
}
const row = (m: { box: Node_ }, label: string) => find(m.box, (n) => n.nodeName === 'LI' && n.textContent.includes(label))!;

for (const mode of ['simple', 'advanced'] as const) {
  test(`in ${mode} mode the sentence shows in the row of its own rule only`, async (t) => {
    const m = await page(t, mode);
    const shown = mode === 'simple' ? NOTE.plain : NOTE.tech;
    const hidden = mode === 'simple' ? NOTE.tech : NOTE.plain;
    assert.ok(row(m, RULES[0].labelPlain).textContent.includes(shown));
    assert.equal(row(m, RULES[0].labelPlain).textContent.includes(hidden), false);
    const other = row(m, RULES[1].labelPlain).textContent;
    assert.equal(other.includes(NOTE.plain) || other.includes(NOTE.tech), false);
    assert.equal(/(technical detail|plain wording)/.test(other), false);
  });
}

test('Edit, Move and Remove of a row with a note still work', async (t) => {
  const m = await page(t, 'simple');
  m.net.on('POST /api/rules/r1/move', () => ({ changeId: 'c1', note: { code: 'x', tech: 'x', plain: 'Rule moved to place 2.' } }));
  m.net.on('DELETE /api/rules/r1', () => ({ changeId: 'c2', note: { code: 'x', tech: 'x', plain: 'Rule removed.' } }));
  await press(m.button(`Move down: ${RULES[0].labelPlain}`));
  await m.settle();
  await press(m.button(`Remove: ${RULES[0].labelPlain}`));
  await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path}`), ['POST /api/rules/r1/move', `DELETE /api/rules/r1`]);
  assert.equal(dialogs(m.box).length, 0);
  await press(m.button(`Edit: ${RULES[0].labelPlain}`));
  await m.settle();
  assert.ok(find(m.box, (n) => n.nodeName === 'FORM'));
});
