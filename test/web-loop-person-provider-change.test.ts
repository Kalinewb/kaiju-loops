// Giving a person another AI provider can clear their exact model. The message with Undo says so, since Simple mode never
// shows the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';

const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const LONG = 'Changed Ada. The exact model was cleared, because it belongs to the other AI provider.';

async function loop(t: TestContext, had: string | null, after: string | null) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  const ada = {
    id: 'a1', template: 'engineer', name: 'Ada', jobLine: 'Builds.', instructions: '', may: 'write', runs: 'always', runsArg: null,
    providerId: 'v1', modelTier: 'standard', modelId: had, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1,
  };
  const undone: string[] = [];
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [{ ...ada }], choices: { providers: [{ value: 'v1', label: 'Claude' }, { value: 'v2', label: 'Other' }] } }));
  m.net.on('PATCH /api/people/a1', () => new Response(JSON.stringify({ ...ada, providerId: 'v2', modelId: after }), { status: 200, headers: { 'x-change-id': 'c9' } }));
  m.net.on('POST /api/undo/c9', () => { undone.push('c9'); return {}; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && props(n)['aria-label'] === 'Change: Ada')!);
  await m.settle();
  const select = find(m.box, (n) => n.nodeName === 'SELECT' && props(n).value === 'v1')!;
  assert.ok(select, 'the form shows the AI provider');
  await act(async () => { (props(select).onChange as (e: unknown) => void)({ target: { value: 'v2' } }); });
  await m.settle();
  return { m, undone };
}

test('a cleared model is said, and Undo posts the change id', async (t) => {
  const { m, undone } = await loop(t, 'claude-test-id', null);
  assert.ok(m.view().includes(LONG));
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Undo')!);
  await m.settle();
  assert.deepEqual(undone, ['c9']);
});

for (const [name, had, after] of [['had no exact model', null, null], ['still has one', 'claude-test-id', 'claude-test-id']] as const) {
  test(`the short sentence shows when the person ${name}`, async (t) => {
    const v = (await loop(t, had, after)).m.view();
    assert.ok(v.includes('Changed Ada.'));
    assert.equal(v.includes('exact model was cleared'), false);
  });
}
