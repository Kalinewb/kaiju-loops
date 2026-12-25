// Loops, "AI providers": each provider with how it connects, its state in both wordings, its note and how many people use it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, json, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import type { ProviderEntry } from '../shared/providers.ts';

const { LoopsScreen, MachinesScreen, ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const loop = (): LoopEntry => ({ project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: w('loop_running', 'running', 'Running: 2 engineers are at work.') });
const provider = (o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id: 'claude', kind: 'claude', name: 'Claude', how: 'Claude · your Claude plan', connected: true, machines: 1, hasKey: false, usedBy: 3,
  status: w('provider_connected', 'connected: 1 machine ready', 'Connected and ready.'), note: null, ...o,
});
const gone = provider({ id: 'other', name: 'Other', connected: false, usedBy: 0, machines: 0,
  status: w('provider_not_connected', 'no machine reports it ready', 'Not connected yet.'),
  note: w('provider_note', 'login expired on m1', 'Sign in again on the computer.') });

async function screen(t: TestContext, o: { providers?: ProviderEntry[]; people?: number; mode?: 'simple' | 'advanced'; fail?: boolean }) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: o.mode ?? 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  let failed = !o.fail;
  m.net.on('GET /api/loops', () => ({ loops: [loop()] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => {
    if (!failed) { failed = true; return json(500, { error: 'The AI providers could not be read.' }); }
    return { providers: o.providers ?? [], people: o.people ?? 3 };
  });
  await act(async () => { await router.navigate('/loops/providers'); });
  await m.settle();
  return Object.assign(m, { go: async (path: string) => { await act(async () => { await router.navigate(path); }); await m.settle(); } });
}

test('the heading and its sentence show, with the provider name and how it connects', async (t) => {
  const m = await screen(t, { providers: [provider()] });
  const v = m.view();
  assert.match(v, /AI providers/); assert.match(v, /Each person in a loop can use a different one\./);
  assert.match(v, /Claude · your Claude plan/);
  await m.go('/loops');
  assert.ok(m.view().indexOf('AI providers') < m.view().indexOf('Machines'));
});

test('Simple mode shows the plain status and the note only for the not-connected provider', async (t) => {
  const m = await screen(t, { providers: [provider(), gone] });
  const v = m.view();
  assert.match(v, /Connected and ready\./); assert.match(v, /Not connected yet\./);
  assert.match(v, /Sign in again on the computer\./);
  assert.equal(v.match(/Sign in again/g)?.length, 1);
  assert.doesNotMatch(v, /no machine reports it ready/);
});

test('Advanced mode shows the technical status first', async (t) => {
  const m = await screen(t, { providers: [provider(), gone], mode: 'advanced' });
  const v = m.view();
  assert.match(v, /connected: 1 machine ready/); assert.match(v, /no machine reports it ready/); assert.match(v, /login expired on m1/);
  assert.doesNotMatch(v, /Connected and ready\./);
});

test('the usage line says every person, a count, or nobody', async (t) => {
  let m = await screen(t, { providers: [provider({ usedBy: 3 })], people: 3 });
  assert.match(m.view(), /Used by every person/);
  m = await screen(t, { providers: [provider({ usedBy: 2 })], people: 3 });
  assert.match(m.view(), /Used by 2 of 3 people/);
  m = await screen(t, { providers: [provider({ usedBy: 1 })], people: 1 });
  assert.match(m.view(), /Used by every person/);
  m = await screen(t, { providers: [provider({ usedBy: 0 })], people: 3 });
  assert.match(m.view(), /Nobody uses it yet/);
});

test('with no provider the section says none is known yet', async (t) => {
  const m = await screen(t, { providers: [], people: 0 });
  assert.match(m.view(), /No AI provider is known yet\. One shows here when a machine that has Claude Code installed joins, or connect an address below\./);
});

test('a failed read shows the section error with Try again and leaves the cards and machines to show', async (t) => {
  const m = await screen(t, { providers: [provider()], fail: true });
  const v = m.view();
  assert.match(v, /The AI providers could not be read\./);
  assert.ok(byText(m.box as Node_, 'button', 'Try again'));
  await m.go('/loops');
  assert.match(m.view(), /Notch/);
  await m.go('/loops/machines');
  assert.match(m.view(), /Where the loops run\./);
});
