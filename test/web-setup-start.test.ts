// "Add a project", last step "Start": Finish shows it, "Start the loop" starts the new project's loop, offers Undo and goes to Now.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const DRAFT = { id: 'p2', name: 'Thing', setup_state: 'setting_up', values: FULL };

async function page(t: TestContext, o: { view: 'guided' | 'all'; refuse?: string }) {
  let at = '/setup';
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }], { initialEntries: ['/setup'] });
  router.subscribe((s) => { at = s.location.pathname; });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted & { path: () => string } = Object.assign(await mount(t, () => createElement(Later)), { path: () => at });
  m.net.on('GET /api/projects', () => ({ projects: [DRAFT], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('POST /api/projects/p2/finish', () => new Response(JSON.stringify({ id: 'p2', setup_state: 'ready' }), { status: 200, headers: { 'x-change-id': 'c2' } }));
  let refuse = o.refuse;
  m.net.on('POST /api/loops/p2/start', () => refuse
    ? json(400, { error: refuse })
    : new Response(JSON.stringify({ project_id: 'p2', state: 'running' }), { status: 200, headers: { 'x-change-id': 'c3' } }));
  m.net.on('POST /api/undo/c3', () => ({ ok: true }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: o.view }); show(true); });
  await m.settle();
  return Object.assign(m, { allow: () => { refuse = undefined; } });
}

const btn = (m: Mounted, text: string) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent === text);
const alertText = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent).join('|');
const starts = (m: Mounted) => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/loops/p2/start');

async function reachStart(m: Mounted, view: 'guided' | 'all') {
  if (view === 'all') {
    await act(async () => { await press(btn(m, 'Finish')[0]!); });
    await m.settle();
    return;
  }
  for (let i = 0; i < 4; i++) {
    const f = find(m.box, (n) => n.nodeName === 'FORM')!;
    await act(async () => props(f).onSubmit({ preventDefault() {} }));
    await m.settle();
  }
}

for (const view of ['guided', 'all'] as const) {
  test(`${view}: Finish shows the Start step instead of going to Now`, async (t) => {
    const m = await page(t, { view });
    await reachStart(m, view);
    assert.equal(m.path(), '/setup');
    assert.equal(btn(m, 'Start the loop').length, 1);
    assert.ok(byText(m.box, 'h2', 'Start'));
    assert.match(m.box.textContent ?? '', /The first task starts within a few minutes\. You will see it on Now\./);
    assert.equal(starts(m).length, 0);
  });
}

test('Start the loop posts once, offers Undo that posts the undo, and ends on Now', async (t) => {
  const m = await page(t, { view: 'all' });
  await reachStart(m, 'all');
  await act(async () => { await press(btn(m, 'Start the loop')[0]!); });
  await m.settle();
  assert.equal(starts(m).length, 1);
  assert.equal(m.path(), '/now');
  assert.match(m.box.textContent ?? '', /Thing is running\./);
  const undo = btn(m, 'Undo');
  assert.ok(undo.length >= 1);
  await act(async () => { await press(undo[undo.length - 1]!); });
  await m.settle();
  assert.ok(m.net.sent.some((s) => s.method === 'POST' && (s.path === '/api/undo/c3')));
});

test('a refused start shows its words, stays on setup and can be pressed again', async (t) => {
  const m = await page(t, { view: 'all', refuse: 'Choose a machine for this project first.' });
  await reachStart(m, 'all');
  await act(async () => { await press(btn(m, 'Start the loop')[0]!); });
  await m.settle();
  assert.equal(m.path(), '/setup');
  assert.match(alertText(m), /Choose a machine for this project first\./);
  assert.ok(!('disabled' in btn(m, 'Start the loop')[0]!.attributes));
  m.allow();
  await act(async () => { await press(btn(m, 'Start the loop')[0]!); });
  await m.settle();
  assert.equal(starts(m).length, 2);
  assert.equal(m.path(), '/now');
});
