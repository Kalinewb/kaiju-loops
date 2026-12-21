// Loops: every project card links to its Loop page with 'Open loop', a plain link, whatever the loop's state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, dialogs, filled, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const w = (code: string, tech: string, plain: string) => ({ code, tech, plain });
const entry = (id: string, name: string, o: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: id, name, stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: 'Laptop',
  reason: w('loop_stopped_ready', 'stopped · setup complete', 'Stopped: ready to start.'), ...o,
});

async function loops(t: TestContext, list: LoopEntry[]) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: list }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return m;
}
const links = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'A' && n.textContent.trim() === 'Open loop');

test('each card has one Open loop link to its own Loop page, ids encoded', async (t) => {
  const m = await loops(t, [
    entry('p1', 'Notch', { state: 'running', reason: w('loop_running', 'running', 'Running: 2 engineers are at work.') }),
    entry('my proj/x', 'Draft', { setup_state: 'setting_up', machine: null }),
  ]);
  const found = links(m.box);
  assert.equal(found.length, 2);
  assert.deepEqual(found.map((a) => a.attributes.href), ['/loop/p1', '/loop/my%20proj%2Fx']);
  const cards = (m.box.all() as Node_[]).filter((n) => n.nodeName === 'SECTION' && String(n.attributes['aria-labelledby'] ?? '').startsWith('loop-'));
  assert.equal(cards.length, 2);
  for (const c of cards) assert.equal(links(c).length, 1);
  assert.equal(found[0].attributes['data-variant'], 'plain');
  assert.match(String(found[0].attributes.class ?? found[0].attributes.className ?? ''), /min-h-target/);
});

test('the link leaves the filled button as it was and opens no dialog', async (t) => {
  const m = await loops(t, [entry('p1', 'Notch'), entry('p2', 'Kaiju')]);
  const f = filled(m.box);
  assert.equal(f.length, 1);
  assert.equal(f[0].textContent.trim(), 'Start');
  assert.equal(dialogs(m.box).length, 0);
  assert.ok(find(m.box, (n) => n.nodeName === 'A' && n.textContent.trim() === 'Open loop'));
});
