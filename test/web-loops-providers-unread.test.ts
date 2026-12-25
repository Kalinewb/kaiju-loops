// Loops, "AI providers": a list that cannot be read says why in both wordings, as the machines beside it do, and
// 'Try again' reads it again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { MachineEntry } from '../shared/machines.ts';
import type { ProviderEntry } from '../shared/providers.ts';

const { MachinesScreen, ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const PLAIN = 'The AI providers could not be read.';
const TECH = 'providers query failed: database is locked';
const machine: MachineEntry = { id: 'm1', name: 'Server', state: 'ready', status: w('machine_ready', 'ready', 'Ready for work.'), detail: '8 cores, 16 GB', runs: [], lastSeenAt: 1, engineerSlots: 1, testSlots: 1 };
const provider: ProviderEntry = {
  id: 'claude', kind: 'claude', name: 'Claude', how: 'Claude · your Claude plan', connected: true, machines: 1, hasKey: false, usedBy: 0,
  status: w('provider_connected', 'connected: 1 machine ready', 'Connected and ready.'), note: null,
};

/** The page of the AI providers whose first read of the providers is refused with `body`; later reads work. */
async function screen(t: TestContext, mode: 'simple' | 'advanced', body: { error: string; tech?: string }) {
  const router = createMemoryRouter([{ path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  let reads = 0;
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [machine] }));
  m.net.on('GET /api/providers', () => (reads++ === 0 ? json(500, body) : { providers: [provider], people: 1 }));
  await act(async () => { await router.navigate('/loops/providers'); });
  await m.settle();
  return Object.assign(m, { go: async (path: string) => { await act(async () => { await router.navigate(path); }); await m.settle(); } });
}
/** The failure's own box, so that a button of another part of the screen does not count. */
const failure = (m: { box: Node_ }) => find(m.box, (n) => n.attributes?.role === 'alert');

test('Simple shows the plain sentence, with the technical one behind a button', async (t) => {
  const m = await screen(t, 'simple', { error: PLAIN, tech: TECH });
  const box = failure(m)!;
  assert.ok(box.textContent.includes(PLAIN));
  assert.ok(!box.textContent.includes(TECH));
  await press(byText(box, 'button', 'Show technical detail'));
  assert.ok(failure(m)!.textContent.includes(TECH));
});

test('Advanced shows the technical sentence, with the plain one a press away', async (t) => {
  const m = await screen(t, 'advanced', { error: PLAIN, tech: TECH });
  const box = failure(m)!;
  assert.ok(box.textContent.includes(TECH));
  assert.ok(!box.textContent.includes(PLAIN));
  await press(byText(box, 'button', 'Show plain wording'));
  assert.ok(failure(m)!.textContent.includes(PLAIN));
});

test('with only one wording there is no button for another', async (t) => {
  for (const mode of ['simple', 'advanced'] as const) {
    const m = await screen(t, mode, { error: PLAIN });
    const box = failure(m)!;
    assert.ok(box.textContent.includes(PLAIN));
    assert.equal(byText(box, 'button', 'Show technical detail'), undefined);
    assert.equal(byText(box, 'button', 'Show plain wording'), undefined);
  }
});

test("'Try again' reads the list again and the failure goes, and the machines still show on their page", async (t) => {
  const m = await screen(t, 'simple', { error: PLAIN, tech: TECH });
  await press(byText(failure(m)!, 'button', 'Try again'));
  await m.settle();
  assert.equal(m.net.sent.filter((s) => s.path === '/api/providers').length, 2);
  assert.equal(failure(m), undefined);
  assert.doesNotMatch(m.view(), /could not be read|database is locked/);
  assert.match(m.view(), /Claude · your Claude plan/);
  await m.go('/loops/machines');
  assert.match(m.view(), /Server/);
  assert.match(m.view(), /Ready for work\./);
});
