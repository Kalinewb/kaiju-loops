// "What do you want to build?" while a round waits: the cause under 'Thinking of questions', in the wording of the mode, read
// again when a machine changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const PICKUP = { code: 'start_wait_pickup', tech: 'start talk queued: not claimed yet', plain: 'The computer picks this up within a few seconds.' };
const AWAY = { code: 'start_wait_machine', tech: 'start talk queued: no heartbeat from Laptop since 14:20', plain: 'The computer "Laptop" has not answered since 14:20.' };
const talkOf = (over: Record<string, unknown> = {}) => ({ state: 'waiting', idea: 'A place for my recipes', answered: [], questions: [], summary: null, failure: null, cost_usd: 0, ...over });

/** The page on a draft whose talk is what the stub holds. */
async function page(t: TestContext, mode: 'simple' | 'advanced', talk: Record<string, unknown>) {
  const server = { talk };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p2', name: '', setup_state: 'setting_up', values: {} }], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p2/start-talk', () => server.talk);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  const status = () => find(m.box, (n: Node_) => n.attributes.role === 'status' && /^(Thinking of questions|Your idea is waiting to be asked)/.test(n.textContent));
  const reads = () => m.net.sent.filter((s) => s.path.endsWith('/start-talk')).length;
  return Object.assign(m, { server, status, reads });
}

for (const [mode, shown, hidden] of [['simple', AWAY.plain, AWAY.tech], ['advanced', AWAY.tech, AWAY.plain]] as const) {
  test(`${mode}: a waiting round says why, and a change of a machine shows the new cause`, async (t) => {
    const [first, firstHidden] = mode === 'simple' ? [PICKUP.plain, PICKUP.tech] : [PICKUP.tech, PICKUP.plain];
    const m = await page(t, mode, talkOf({ wait: PICKUP }));
    assert.ok(m.status()!.textContent.startsWith('Thinking of questions'));
    assert.ok(m.status()!.textContent.includes(first));
    assert.ok(!m.status()!.textContent.includes(firstHidden));
    const before = m.reads();
    m.server.talk = talkOf({ wait: AWAY });
    await act(async () => markStale('machines'));
    await m.settle();
    assert.equal(m.reads(), before + 1);
    assert.ok(m.status()!.textContent.includes(shown));
    assert.ok(!m.status()!.textContent.includes(hidden));
    assert.ok(!m.status()!.textContent.includes(first));
    assert.ok(m.status()!.textContent.startsWith('Your idea is waiting to be asked'));
  });
}

test('a waiting or thinking talk without a cause shows as before', async (t) => {
  for (const state of ['waiting', 'thinking']) {
    const m = await page(t, 'simple', talkOf({ state }));
    assert.equal(m.status()!.textContent, 'Thinking of questions', state);
  }
});
