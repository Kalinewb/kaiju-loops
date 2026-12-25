// "Runs on" on the Loop page offers the project's own machines when the server gives it a list, else the shared ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { LoopSettingsScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const STORED = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null, name: 'App', machine_id: 's1', stage: 'development', owner_only_paths: [] };
const SHARED = [{ value: 'm1', label: 'My laptop' }];
const OWN = [{ value: 'm1', label: 'My laptop' }, { value: 's1', label: 'Sample machine' }];

async function offered(t: TestContext, project: { machine_id?: string; machines?: typeof OWN }) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loop/:project/settings', element: createElement(Fragment, null, createElement(LoopSettingsScreen), createElement(ToastHost)) }], { initialEntries: ['/loop/p1/settings'] });
  const m = await mount(t, () => createElement(Later));
  const { machine_id = STORED.machine_id, machines } = project;
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', setup_state: 'ready', values: { ...STORED, machine_id }, ...(machines && { machines }) }], choices: { machines: SHARED } }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const all = (box: Node_, tag: string) => (box.all() as Node_[]).filter((n) => n.nodeName === tag);
  const section = all(m.box, 'SECTION').find((s) => all(s, 'H2').some((h) => h.textContent === 'The project'))!;
  await press(all(section, 'BUTTON').find((b) => b.textContent.endsWith('the project details'))!);
  await m.settle();
  const label = find(section, (n) => n.nodeName === 'LABEL' && n.textContent === 'Runs on')!;
  const control = find(section, (n) => n.attributes.id === (label.attributes.for ?? props(label).htmlFor))!;
  return { names: all(control, 'OPTION').map((o) => o.textContent), value: props(control).value };
}

test('a project with a list of its own is offered that list', async (t) => {
  assert.deepEqual(await offered(t, { machines: OWN }), { names: ['My laptop', 'Sample machine'], value: 's1' });
});

test('a project without one is offered the shared machines', async (t) => {
  assert.deepEqual(await offered(t, { machine_id: 'm1' }), { names: ['My laptop'], value: 'm1' });
});
