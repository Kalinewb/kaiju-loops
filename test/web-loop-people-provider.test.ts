// The Model line on each person card on the Loop page names the provider too: "Claude · Standard".
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';

const { LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const person = (o: Record<string, unknown>) => ({
  id: 'x', template: 'custom', name: 'X', jobLine: 'Does things.', instructions: '', may: 'read', runs: 'on_ask', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1, ...o,
});
const PEOPLE = [
  person({ id: 'a1', name: 'Reviewer', jobLine: 'Reads every change.', providerId: 'v1', modelId: 'claude-test-id', sort: 1 }),
  person({ id: 'a2', name: 'Engineer', jobLine: 'Builds one task each.', providerId: null, modelTier: 'strong', sort: 2 }),
  person({ id: 'a3', name: 'Lead', jobLine: 'Decides who works on what.', providerId: 'gone', modelTier: 'small', sort: 3 }),
];

async function loop(t: TestContext, mode: 'simple' | 'advanced') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/team', element: createElement(Fragment, null, createElement(LoopTeamScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/team'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: PEOPLE.map((p) => ({ ...p })), choices: { providers: [{ value: 'v1', label: 'Claude' }] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: the model line names the provider when it is known, the tier alone otherwise`, async (t) => {
    const v = (await loop(t, mode)).view();
    assert.ok(v.includes('Claude · Standard'), 'provider and tier');
    assert.ok(v.includes('Stronger') && v.includes('Lighter'), 'tier words of the others');
    assert.equal(v.includes('Claude · Stronger'), false, 'no provider, none shown');
    assert.equal(v.includes('Claude · Lighter'), false, 'unknown provider, none shown');
    assert.equal(/ · (Stronger|Lighter)/.test(v), false);
    assert.equal(v.includes('gone'), false);
  });
}

test('the model id stays Advanced-only', async (t) => {
  assert.equal((await loop(t, 'simple')).view().includes('claude-test-id'), false);
  assert.ok((await loop(t, 'advanced')).view().includes('claude-test-id'));
});
