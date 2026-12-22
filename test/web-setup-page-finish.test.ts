// "Add a project", "All settings" view: the Finish button under the form makes the project ready.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

interface Draft { id: string; name: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown> }
const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const DRAFT: Draft = { id: 'p2', name: 'Thing', setup_state: 'setting_up', values: FULL };

async function page(t: TestContext, o: { projects?: Draft[]; view?: 'guided' | 'all'; refuse?: string } = {}) {
  let at = '/setup';
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }], { initialEntries: ['/setup'] });
  router.subscribe((s) => { at = s.location.pathname; });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted & { path: () => string } = Object.assign(await mount(t, () => createElement(Later)), { path: () => at });
  m.net.on('GET /api/projects', () => ({ projects: o.projects ?? [], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('POST /api/projects/p2/finish', () => o.refuse
    ? json(400, { error: o.refuse })
    : new Response(JSON.stringify({ id: 'p2', setup_state: 'ready' }), { status: 200, headers: { 'x-change-id': 'c2' } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  return m;
}

const writes = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/projects'));
const finishButtons = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent === 'Finish');
const alertText = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent).join('|');

test('All settings: Finish finishes the draft once, shows the Start step and offers Undo', async (t) => {
  const m = await page(t, { projects: [DRAFT] });
  assert.equal(finishButtons(m).length, 1);
  await act(async () => { await press(finishButtons(m)[0]!); });
  await m.settle();
  assert.deepEqual(writes(m).map((w) => [w.method, w.path]), [['POST', '/api/projects/p2/finish']]);
  assert.equal(m.path(), '/setup');
  assert.ok(byText(m.box, 'button', 'Start the loop'));
  assert.ok(byText(m.box, 'button', 'Undo'));
});

test('All settings: a refused Finish stays on the page and shows the sentence', async (t) => {
  const m = await page(t, { projects: [DRAFT], refuse: 'Give the project a name first.' });
  await act(async () => { await press(finishButtons(m)[0]!); });
  await m.settle();
  assert.equal(m.path(), '/setup');
  assert.match(alertText(m), /Give the project a name first\./);
});

test('All settings: with no draft Finish is disabled and sends nothing', async (t) => {
  const m = await page(t);
  const [b] = finishButtons(m);
  assert.ok(b);
  assert.ok('disabled' in b.attributes);
  await act(async () => { await press(b); });
  await m.settle();
  assert.deepEqual(writes(m), []);
});

test('Guided view: the page draws no Finish of its own', async (t) => {
  const m = await page(t, { view: 'guided', projects: [DRAFT] });
  assert.equal(finishButtons(m).length, 0);
  assert.equal(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent === 'Finish'), undefined);
});
