// "Add a project", Start step: when the server says the typed idea was not asked, the step says so on the page.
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

const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };
const NOTE = { code: 'start_talk_not_asked', tech: 'setup finished while a start talk round was queued', plain: 'Your idea was not asked.' };
type Opts = { view?: 'guided' | 'all'; mode?: 'simple' | 'advanced'; note?: boolean; earlier?: boolean };

async function page(t: TestContext, o: Opts) {
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: o.earlier ? [] : [{ id: 'p2', name: 'Thing', setup_state: 'setting_up', values: FULL }], choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('GET /api/loops', () => ({ loops: o.earlier ? [{ project_id: 'p2', name: 'Thing', setup_state: 'ready', state: 'setting_up', machine: { id: 'm1', name: 'This laptop' } }] : [] }));
  m.net.on('POST /api/projects/p2/finish', () => new Response(JSON.stringify({ id: 'p2', setup_state: 'ready', ...(o.note && { note: NOTE }) }), { status: 200, headers: { 'x-change-id': 'c2' } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  return m;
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

for (const view of ['guided', 'all'] as const) {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${view}, ${mode}: the Start step says the idea was not asked, in that wording`, async (t) => {
      const m = await page(t, { view, mode, note: true });
      await finish(m, view);
      const line = noteLine(m)!;
      assert.ok(line);
      assert.ok(line.textContent.includes(mode === 'simple' ? NOTE.plain : NOTE.tech));
      assert.ok(!line.textContent.includes(mode === 'simple' ? NOTE.tech : NOTE.plain));
      assert.equal(line.attributes.role, undefined);
      assert.equal(line.attributes.tabindex, undefined);
      const all = nodes(m);
      assert.ok(all.indexOf(line) < all.indexOf(button(m, 'Start the loop')!));
      const heading = find(m.box, (n) => n.nodeName === 'H2' && n.textContent === 'Start')!;
      assert.ok((globalThis as any).document.activeElement === heading);
      assert.ok(button(m, 'Undo'));
    });
  }
}

test('an answer without a note shows nothing more', async (t) => {
  const m = await page(t, {});
  await finish(m, 'all');
  const section = find(m.box, (n) => n.nodeName === 'SECTION')!;
  assert.equal(section.textContent, 'StartThe first task starts within a few minutes. You will see it on Now.Start the loop');
});

test("'Go to the Start step' of an earlier project shows no note", async (t) => {
  const m = await page(t, { earlier: true, note: true });
  await act(async () => { await press(button(m, 'Go to the Start step')!); });
  await m.settle();
  assert.ok(button(m, 'Start the loop'));
  assert.equal(noteLine(m), undefined);
});
