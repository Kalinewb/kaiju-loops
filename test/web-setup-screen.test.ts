// "Add a project": the guided steps and the settings page save to the same draft through the project routes (stubbed here).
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

const MACHINES = [{ value: 'm1', label: 'This laptop' }];
interface Draft { id: string; name: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown> }
const withId = (status: number, body: unknown, id = 'c1') => new Response(JSON.stringify(body), { status, headers: { 'x-change-id': id } });

/** Draws the page against a stubbed server that keeps the projects it was told about. */
async function page(t: TestContext, o: { projects?: Draft[]; view?: 'guided' | 'all'; refuse?: string } = {}) {
  const projects: Draft[] = o.projects ?? [];
  let at = '/setup';
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }, { path: '/now', element: createElement('p', null, 'The Now page') }], { initialEntries: ['/setup'] });
  router.subscribe((s) => { at = s.location.pathname; });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted & { path: () => string } = Object.assign(await mount(t, () => createElement(Later)), { path: () => at });
  m.net.on('GET /api/projects', () => ({ projects, choices: { machines: MACHINES } }));
  m.net.on('POST /api/projects', (b) => {
    if (o.refuse) return json(400, { error: o.refuse });
    projects.unshift({ id: 'p9', name: b.name ?? '', setup_state: 'setting_up', values: { ...b } });
    return withId(201, { id: 'p9', setup_state: 'setting_up', values: { ...b } });
  });
  for (const p of projects.concat({ id: 'p9' } as Draft)) {
    m.net.on(`PATCH /api/projects/${p.id}`, (b) => {
      if (o.refuse) return json(400, { error: o.refuse });
      const d = projects.find((x) => x.id === p.id)!; d.values = { ...d.values, ...b };
      return withId(200, { id: d.id, setup_state: d.setup_state, values: d.values });
    });
    m.net.on(`POST /api/projects/${p.id}/finish`, () => o.refuse ? json(400, { error: o.refuse }) : withId(200, { id: p.id, setup_state: 'ready' }, 'c2'));
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  return m;
}

const writes = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/projects'));
function control(box: Node_, label: string): Node_ {
  const l = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const fill = async (m: Mounted, label: string, value: string) => {
  const c = control(m.box, label);
  await act(async () => props(c).onChange({ target: { value }, currentTarget: c }));
  await act(async () => props(c).onBlur({ target: c }));
  await m.settle();
};
const next = async (m: Mounted) => { const f = find(m.box, (n) => n.nodeName === 'FORM')!; await act(async () => props(f).onSubmit({ preventDefault() {} })); await m.settle(); };
const alertText = (m: Mounted) => (m.box.all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent).join('|');
const FULL = { repo_url: 'https://github.com/someone/thing', name: 'Thing', machine_id: 'm1', stage: 'maintained' };

test('opening the page with no draft sends nothing, and keeps the heading and the way back', async (t) => {
  const m = await page(t);
  assert.deepEqual(writes(m), []);
  assert.match(m.view(), /Add a project/);
  assert.ok(byText(m.box, 'a', 'Back to the app'));
});

test('the first change makes the project, the next changes only the new key on the new id', async (t) => {
  const m = await page(t);
  await fill(m, 'Where is the code?', 'https://github.com/someone/thing');
  assert.deepEqual(writes(m).map((w) => [w.method, w.path, w.body]), [['POST', '/api/projects', { repo_url: 'https://github.com/someone/thing' }]]);
  await fill(m, 'Name', 'Thing');
  assert.deepEqual(writes(m).slice(1).map((w) => [w.method, w.path, w.body]), [['PATCH', '/api/projects/p9', { name: 'Thing' }]]);
  assert.match(m.view(), /Project details saved\./);
});

test('a draft that exists is resumed with its values and nothing is made', async (t) => {
  const m = await page(t, { projects: [
    { id: 'p2', name: 'Thing', setup_state: 'setting_up', values: { repo_url: 'https://github.com/someone/thing', name: 'Thing' } },
    { id: 'p1', name: 'Old', setup_state: 'ready', values: { name: 'Old' } },
  ] });
  assert.equal(props(control(m.box, 'Name')).value, 'Thing');
  await fill(m, 'Name', 'Thing two');
  assert.deepEqual(writes(m).map((w) => [w.method, w.path, w.body]), [['PATCH', '/api/projects/p2', { name: 'Thing two' }]]);
});

test('a refused change shows the plain reason and the stored value comes back', async (t) => {
  const m = await page(t, { projects: [{ id: 'p2', name: 'Thing', setup_state: 'setting_up', values: { name: 'Thing' } }], refuse: 'That name is taken.' });
  await fill(m, 'Name', 'Other');
  assert.match(alertText(m), /That name is taken\./);
  assert.equal(props(control(m.box, 'Name')).value, 'Thing');
});

test('Finish calls the finish route, offers Undo and shows the Start step', async (t) => {
  const m = await page(t, { view: 'guided', projects: [{ id: 'p2', name: 'Thing', setup_state: 'setting_up', values: FULL }] });
  for (let i = 0; i < 4; i++) await next(m);
  assert.deepEqual(writes(m).map((w) => [w.method, w.path]), [['POST', '/api/projects/p2/finish']]);
  assert.equal(m.path(), '/setup');
  assert.ok(byText(m.box, 'button', 'Start the loop'));
  assert.ok(byText(m.box, 'button', 'Undo'));
});

test('a refused Finish stays on the page and says why', async (t) => {
  const m = await page(t, { view: 'guided', refuse: 'Give the project a name first.', projects: [{ id: 'p2', name: 'Thing', setup_state: 'setting_up', values: FULL }] });
  for (let i = 0; i < 4; i++) await next(m);
  assert.equal(m.path(), '/setup');
  assert.match(alertText(m), /Give the project a name first\./);
});

test('Guided and All settings send the same request for the same input', async (t) => {
  const m = await page(t, { view: 'guided' });
  await fill(m, 'Where is the code?', '  https://github.com/someone/thing  ');
  const guided = writes(m).map((w) => [w.method, w.path, w.body]);
  assert.equal(guided.length, 1);
  // The other view on a fresh stub server: no draft yet, so the first change is a POST again.
  const again = await page(t, { view: 'all' });
  await fill(again, 'Where is the code?', '  https://github.com/someone/thing  ');
  assert.deepEqual(writes(again).map((w) => [w.method, w.path, w.body]), guided);
});

test('two changes made before the first is answered make one project, then change it', async (t) => {
  const m = await page(t);
  const a = control(m.box, 'Where is the code?'), b = control(m.box, 'Name');
  // Both answers leave together, with no render between them.
  await act(async () => {
    props(a).onChange({ target: { value: 'https://github.com/someone/thing' }, currentTarget: a });
    props(b).onChange({ target: { value: 'Thing' }, currentTarget: b });
    props(a).onBlur({ target: a });
    props(b).onBlur({ target: b });
  });
  await m.settle();
  assert.deepEqual(writes(m).map((w) => [w.method, w.path, w.body]), [
    ['POST', '/api/projects', { repo_url: 'https://github.com/someone/thing' }],
    ['PATCH', '/api/projects/p9', { name: 'Thing' }],
  ]);
});
