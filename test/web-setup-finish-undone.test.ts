// "Add a project": Undo of the finish, seen in the list of loops, takes the Start step away and brings the setup back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const NOTE = { code: 'start_talk_not_asked', tech: 'setup finished while a start talk round was queued', plain: 'Your idea was not asked.' };
type Listed = 'setting_up' | 'ready' | 'gone';

async function page(t: TestContext, view: 'guided' | 'all', earlier = false) {
  // What the server holds. The list of loops can be told apart from it, to answer with something old.
  const server = { listed: (earlier ? 'ready' : 'setting_up') as Listed, afterFinish: 'ready' as Listed };
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: server.listed === 'gone' ? [] : [{ id: 'p2', name: 'Thing', setup_state: server.listed, values: FULL }], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('GET /api/loops', () => ({ loops: server.listed === 'gone' ? [] : [{ project_id: 'p2', name: 'Thing', setup_state: server.listed, state: 'setting_up', machine: { id: 'm1', name: 'This laptop' } }] }));
  m.net.on('POST /api/projects/p2/finish', () => { server.listed = server.afterFinish; return new Response(JSON.stringify({ id: 'p2', setup_state: 'ready', note: NOTE }), { status: 200, headers: { 'x-change-id': 'c2' } }); });
  m.net.on('POST /api/undo/c2', () => { server.listed = 'setting_up'; return {}; });
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: view }); show(true); });
  await m.settle();
  /** The server changes and the screen reads again, as after a message on the stream. */
  const becomes = async (to: Listed) => { server.listed = to; await act(async () => { markStale(); }); await m.settle(); };
  return { m, server, becomes };
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const button = (m: Mounted, text: string) => nodes(m).find((n) => n.nodeName === 'BUTTON' && n.textContent === text);

async function finish(m: Mounted, view: 'guided' | 'all') {
  if (view === 'all') await act(async () => { await press(button(m, 'Finish')!); });
  else {
    for (let i = 0; i < 4; i++) {
      const f = find(m.box, (n) => n.nodeName === 'FORM')!;
      await act(async () => props(f).onSubmit({ preventDefault() {} }));
      await m.settle();
    }
  }
  await m.settle();
}

/** The paragraph that holds the note, when the step shows one. */
const noteLine = (m: Mounted) => nodes(m).find((n) => n.nodeName === 'P' && (n.textContent.includes(NOTE.plain) || n.textContent.includes(NOTE.tech)));

const heading = (m: Mounted) => find(m.box, (n) => n.nodeName === 'H1')!;
const onStartStep = (m: Mounted) => {
  assert.ok(button(m, 'Start the loop'));
  assert.ok(noteLine(m));
};
function backOnSetup(m: Mounted, view: 'guided' | 'all') {
  assert.equal(button(m, 'Start the loop'), undefined);
  assert.equal(noteLine(m), undefined);
  assert.ok(button(m, view === 'guided' ? 'Next' : 'Finish'));
  assert.ok((globalThis as any).document.activeElement === heading(m));
}

for (const view of ['guided', 'all'] as const) {
  test(`${view}: Undo of the finish brings the setup back, with the keyboard on its heading; Finish shows the Start step again`, async (t) => {
    const { m } = await page(t, view);
    await finish(m, view);
    onStartStep(m);
    await act(async () => { await press(button(m, 'Undo')!); });
    await m.settle();
    backOnSetup(m, view);
    assert.ok(m.box.textContent.includes('You are still setting up Thing.'));
    await finish(m, view);
    onStartStep(m);
  });

  test(`${view}: an old answer that still says 'being set up' right after Finish keeps the Start step`, async (t) => {
    const { m, server, becomes } = await page(t, view);
    server.afterFinish = 'setting_up';
    await finish(m, view);
    onStartStep(m);
    await becomes('setting_up');
    onStartStep(m);
    await becomes('ready');
    onStartStep(m);
    await becomes('setting_up');
    backOnSetup(m, view);
  });

  test(`${view}: a project that is gone from the list after it was seen as set up leads back`, async (t) => {
    const { m, becomes } = await page(t, view);
    await finish(m, view);
    await becomes('gone');
    backOnSetup(m, view);
    assert.ok(!m.box.textContent.includes('You are still setting up'));
  });
}

test("Undo of the finish after 'Go to the Start step' leads back too", async (t) => {
  const { m, becomes } = await page(t, 'all', true);
  await act(async () => { await press(button(m, 'Go to the Start step')!); });
  await m.settle();
  assert.ok(button(m, 'Start the loop'));
  await becomes('setting_up');
  backOnSetup(m, 'all');
});
