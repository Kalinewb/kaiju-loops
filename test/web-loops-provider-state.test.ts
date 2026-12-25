// Loops, "AI providers": a provider with a key but no model shows "Needs a model"; the other chips stay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { ProviderEntry } from '../shared/providers.ts';
import { words } from '../shared/words.ts';

const { ProvidersScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');

const provider = (id: string, code: string, o: Partial<ProviderEntry> = {}): ProviderEntry => ({
  id, kind: 'claude-code', name: id, how: 'an address you give', connected: true, machines: 0, hasKey: true, usedBy: 0,
  status: words(code, { machines: 1 }), note: null, ...o,
});

async function screen(t: TestContext, providers: ProviderEntry[], mode: 'simple' | 'advanced') {
  const router = createMemoryRouter([{ path: '/loops/providers', element: createElement(ProvidersScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router })), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/providers', () => ({ providers, people: 0 }));
  await act(async () => { await router.navigate('/loops/providers'); });
  await m.settle();
  return m;
}

// The chip on the row of this provider, so that the status sentence beside it cannot answer for it.
function chip(box: Node_, name: string) {
  const row = find(box, (n) => n.nodeName === 'LI' && n.textContent.startsWith(name));
  assert.ok(row, `no row for ${name}`);
  return find(row, (n) => /(^| )chip( |$)/.test(n.attributes.class ?? ''))?.textContent;
}

const needs = provider('Empty', 'provider_needs_model');

test('the chip says "Needs a model", with the plain sentence in Simple mode', async (t) => {
  const m = await screen(t, [needs], 'simple');
  const v = m.view();
  assert.equal(chip(m.box, 'Empty'), 'Needs a model');
  assert.ok(v.includes(words('provider_needs_model').plain));
  assert.ok(!v.includes(words('provider_needs_model').tech));
});

test('Advanced mode shows the technical sentence', async (t) => {
  const m = await screen(t, [needs], 'advanced');
  const v = m.view();
  assert.equal(chip(m.box, 'Empty'), 'Needs a model');
  assert.ok(v.includes(words('provider_needs_model').tech));
  assert.ok(!v.includes(words('provider_needs_model').plain));
});

test('a ready provider and one that is not connected keep their chips', async (t) => {
  const ready = provider('Ready', 'provider_key_ready');
  const off = provider('Off', 'provider_needs_key', { connected: false, hasKey: false });
  const m = await screen(t, [ready, off], 'simple');
  assert.equal(chip(m.box, 'Ready'), 'Connected');
  assert.equal(chip(m.box, 'Off'), 'Not connected');
});
