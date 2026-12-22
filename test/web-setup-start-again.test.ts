// "Add a project": a project that was set up but whose loop never started offers the Start step again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const entry = (project_id: string, name: string, setup_state: string, state: string) => ({
  project_id, name, stage: 'maintained', setup_state, state, engineers_max: 1, machine: 'This laptop',
  reason: { code: 'x', tech: 'x', plain: 'x' },
});

async function page(t: TestContext, loops: () => Response | object) {
  let at = '/setup';
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }], { initialEntries: ['/setup'] });
  router.subscribe((s) => { at = s.location.pathname; });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted & { path: () => string } = Object.assign(await mount(t, () => createElement(Later)), { path: () => at });
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/loops', loops);
  m.net.on('POST /api/loops/p3/start', () => new Response(JSON.stringify({ project_id: 'p3', state: 'running' }), { status: 200, headers: { 'x-change-id': 'c9' } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m;
}
const btn = (m: Mounted, text: string) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent === text);
const LINE = /is set up, but its loop has not started yet\./;

test('a set-up project whose loop never started offers the Start step and starts it', async (t) => {
  const m = await page(t, () => ({ loops: [entry('p3', 'Notch', 'ready', 'setting_up')] }));
  assert.match(m.box.textContent ?? '', /Notch is set up, but its loop has not started yet\./);
  await act(async () => { await press(btn(m, 'Go to the Start step')[0]!); });
  await m.settle();
  assert.ok(byText(m.box, 'h2', 'Start'));
  assert.equal(btn(m, 'Go to the Start step').length, 0);
  await act(async () => { await press(btn(m, 'Start the loop')[0]!); });
  await m.settle();
  assert.equal(m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/loops/p3/start').length, 1);
  assert.equal(m.path(), '/now');
});

test('running, stopped and still-setting-up projects show no such line', async (t) => {
  const m = await page(t, () => ({ loops: [entry('a', 'A', 'ready', 'running'), entry('b', 'B', 'ready', 'stopped'), entry('c', 'C', 'setting_up', 'setting_up')] }));
  assert.doesNotMatch(m.box.textContent ?? '', LINE);
  assert.equal(btn(m, 'Go to the Start step').length, 0);
});

test('an unreadable loops list adds nothing and the setup form still shows', async (t) => {
  const m = await page(t, () => json(500, { error: 'broken' }));
  assert.doesNotMatch(m.box.textContent ?? '', LINE);
  assert.ok((m.box.textContent ?? '').length > 0);
  assert.ok(btn(m, 'Finish').length === 1);
});
