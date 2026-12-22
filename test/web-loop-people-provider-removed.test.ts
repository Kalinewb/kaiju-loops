// A person whose AI provider was removed says so on their card, without showing the provider id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, mount } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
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

async function loop(t: TestContext, mode: 'simple' | 'advanced', choices: unknown = { providers: [{ value: 'v1', label: 'Claude' }] }) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: PEOPLE.map((p) => ({ ...p })), ...(choices ? { choices } : {}) }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}

const NOTE = 'its AI provider was removed. Press Change to pick another.';
const count = (v: string) => v.split(NOTE).length - 1;

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: a person whose provider was removed says so, once, without the id`, async (t) => {
    const v = (await loop(t, mode)).view();
    assert.ok(v.includes(`Lighter · ${NOTE}`), 'note after the tier word');
    assert.equal(count(v), 1, 'only the person with providerId gone');
    assert.ok(v.includes('Claude · Standard') && v.includes('Stronger'), 'listed provider and default provider show no note');
    assert.equal(v.includes('Stronger · its'), false);
    assert.equal(v.includes('Standard · its'), false);
    assert.equal(v.includes('gone'), false);
  });

  test(`${mode}: no note while the provider choices are not loaded`, async (t) => {
    const v = (await loop(t, mode, null)).view();
    assert.equal(count(v), 0);
    assert.equal(v.includes('gone'), false);
  });
}
