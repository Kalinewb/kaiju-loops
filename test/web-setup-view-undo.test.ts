// Undo of the setup view puts back exactly what was stored: a person who never chose has none stored afterwards.
import { act } from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { createElement, mount, byText, choose, eventSources, find, json, press, props } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import type { TestContext } from 'node:test';
import type { Me } from '../shared/api.ts';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');

const derived = { user: { id: 'u1', name: 'Owner' }, mode: 'simple' } as unknown as Me; // no stored setup: the server derives it
const start = (t: TestContext) => mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/loop/notch/settings'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }), { me: { ...derived, setup: 'guided' } as Me });
const option = (m: Mounted, v: string) => find(m.box, (n) => n.nodeName === 'INPUT' && props(n)?.value === v)!;
const patches = (m: Mounted) => m.net.sent.filter((s) => s.method === 'PATCH' && s.path === '/api/me/prefs');

test('Undo posts the recorded change and sends no second PATCH', async (t) => {
  const m = await start(t);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'notch', name: 'notch' }] }));
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  m.net.on('PATCH /api/me/prefs', (b) => new Response(JSON.stringify({ ...derived, ...b }), { status: 200, headers: { 'x-change-id': 'c9' } }));
  m.net.on('POST /api/undo/c9', () => ({ ok: true }));
  m.net.on('GET /api/me', () => ({ ...derived, setup: 'guided' }));
  await choose(option(m, 'all'));
  await m.settle();
  assert.deepEqual(patches(m).map((s) => s.body), [{ setup: 'all' }]);
  assert.match(m.view(), /Setup now opens as All settings\./);
  await press(byText(m.box, 'button', 'Undo'));
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && s.path === '/api/undo/c9'));
  assert.equal(patches(m).length, 1);
  assert.equal(props(option(m, 'guided')).checked, true);
});

test('a change with no id still says what changed and offers no Undo', async (t) => {
  const m = await start(t);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'notch', name: 'notch' }] }));
  await act(async () => { eventSources[0].onmessage!({ data: JSON.stringify({ topic: 'loops' }) }); });
  await m.settle();
  m.net.on('PATCH /api/me/prefs', (b) => json(200, { ...derived, ...b }));
  await choose(option(m, 'all'));
  await m.settle();
  assert.match(m.view(), /Setup now opens as All settings\./);
  assert.equal(byText(m.box, 'button', 'Undo'), undefined);
});
