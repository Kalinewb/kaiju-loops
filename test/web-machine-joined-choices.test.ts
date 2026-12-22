// A machine that joins while a screen is open can be chosen under "Runs on" without a reload.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, eventSources, find, mount, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { openStream } = await import('../web/src/lib/stream.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const NONE_JOINED = 'No machine has joined yet. Add one, then choose it here.';

/** The control with this label, or undefined. */
function control(box: Node_, label: string): Node_ | undefined {
  const l = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  return l && find(box, (n) => n.attributes.id === l.attributes.for);
}
const offered = (select: Node_) => (select.all() as Node_[]).filter((n) => n.nodeName === 'OPTION').map((n) => n.textContent);

/** Draws one screen at `path` with the stream open, against a server whose list of machines the test can grow. */
async function open(t: TestContext, path: string, screen: () => React.ReactElement, serve: (m: Mounted, machines: () => { value: string; label: string }[]) => void) {
  let machines: { value: string; label: string }[] = [];
  const router = createMemoryRouter([{ path, element: createElement(screen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  serve(m, () => machines);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); await router.navigate(path); });
  await act(async () => { openStream(); });
  await m.settle();
  const join = async () => {
    machines = [{ value: 'm1', label: 'This laptop' }];
    await act(async () => { eventSources[0]!.onmessage!({ data: JSON.stringify({ topic: 'machines' }) }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    await m.settle();
  };
  return Object.assign(m, { join });
}

test('on Loops a machine that joins can be chosen on the open card', async (t) => {
  const loop: LoopEntry = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: null, reason: words('loop_no_machine') };
  const m = await open(t, '/loops', LoopsScreen, (m, machines) => {
    m.net.on('GET /api/loops', () => ({ loops: [loop] }));
    m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: machines() } }));
  });
  assert.ok(m.view().includes(NONE_JOINED), m.view());
  assert.ok(!control(m.box, 'Runs on'), 'nothing to choose before a machine joined');

  await m.join();
  assert.ok(!m.view().includes(NONE_JOINED), m.view());
  const select = control(m.box, 'Runs on');
  assert.ok(select, m.view());
  assert.deepEqual(offered(select), ['Choose a machine', 'This laptop']);
});

test('in Add a project a machine that joins is offered, and typed text stays', async (t) => {
  const draft = { id: 'p2', name: 'Thing', setup_state: 'setting_up', values: { name: 'Thing' } };
  const m = await open(t, '/setup', SetupScreen, (m, machines) => {
    m.net.on('GET /api/projects', () => ({ projects: [draft], choices: { machines: machines() } }));
  });
  const before = control(m.box, 'Runs on');
  assert.ok(before, m.view());
  assert.ok(!offered(before).includes('This laptop'));
  // Typed, and the box not left, so nothing is saved yet.
  const name = control(m.box, 'Name')!;
  await act(async () => props(name).onChange({ target: { value: 'Thing two' }, currentTarget: name }));

  await m.join();
  const after = control(m.box, 'Runs on');
  assert.ok(after === before, 'the same list, not a screen drawn again');
  assert.ok(offered(after!).includes('This laptop'), m.view());
  assert.equal(props(control(m.box, 'Name')!).value, 'Thing two');
  assert.deepEqual(m.net.sent.filter((s) => s.method !== 'GET'), []);
});
