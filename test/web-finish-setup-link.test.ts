// 'Finish the setup' opens the project it stands on: its address names the project, on a card on Loops and on the
// project's own page. An address that names no unfinished project opens the newest, as '/setup' does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, filled, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { LoopScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

interface Project { id: string; name: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown> }
const project = (id: string, name: string, setup_state: Project['setup_state'] = 'setting_up'): Project =>
  ({ id, name, setup_state, values: { stage: 'development', name, repo_url: `/srv/${name.toLowerCase()}` } });
// Newest first, as the server lists them.
const GARDEN = project('p2', 'Garden');
const RECIPES = project('p1', 'Recipes');
const DONE = project('p9', 'Shop', 'ready');
const MACHINES = [{ value: 'm1', label: 'This laptop' }];
const me = () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' });

// ---------- the setup page ----------

async function setup(t: TestContext, address: string) {
  const projects = structuredClone([GARDEN, RECIPES, DONE]);
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: [address] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: structuredClone(projects), choices: { machines: MACHINES } }));
  for (const id of ['p1', 'p2']) {
    m.net.on(`PATCH /api/projects/${id}`, (body) => {
      const p = projects.find((x) => x.id === id)!;
      Object.assign(p.values, body);
      return new Response(JSON.stringify(p), { status: 200, headers: { 'x-change-id': 'c2' } });
    });
  }
  await act(async () => { me(); show(true); });
  await m.settle();
  return Object.assign(m, { router });
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const rows = (m: Mounted) => nodes(m).filter((n) => n.nodeName === 'LI' && /Continue/.test(n.textContent));
const box = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
};
const value = (m: Mounted, label: string) => props(box(m, label)).value;
const writes = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/projects'));
const rename = async (m: Mounted, name: string) => {
  const c = box(m, 'Name');
  await act(async () => props(c).onChange({ target: { value: name }, currentTarget: c }));
  await act(async () => props(box(m, 'Name')).onBlur({ target: c }));
  await m.settle();
};

test('the address of the older project opens it with its values, and a change goes to it', async (t) => {
  const m = await setup(t, '/setup?project=p1');
  assert.deepEqual(rows(m).map((r) => r.textContent.includes('Open below')), [false, true], 'the older one is marked as open');
  assert.equal(value(m, 'Name'), 'Recipes');
  assert.equal(value(m, 'Where is the code?'), '/srv/recipes');
  assert.deepEqual(rows(m).map((r) => /Garden|Recipes/.exec(r.textContent)![0]), ['Garden', 'Recipes']);
  await rename(m, 'Cookbook');
  assert.deepEqual(writes(m).map((w) => [w.method, w.path, w.body]), [['PATCH', '/api/projects/p1', { name: 'Cookbook' }]]);
  assert.equal(value(m, 'Name'), 'Cookbook');
});

test('no id, an unknown one or that of a finished project opens the newest', async (t) => {
  for (const address of ['/setup', '/setup?project=nothing', '/setup?project=p9', '/setup?project=']) {
    await t.test(address, async (t) => {
      const m = await setup(t, address);
      assert.equal(value(m, 'Name'), 'Garden');
    });
  }
});

test('a later change of the address does not swap the form', async (t) => {
  const m = await setup(t, '/setup?project=p1');
  await act(async () => { await m.router.navigate('/setup?project=p2'); });
  await m.settle();
  assert.equal(value(m, 'Name'), 'Recipes');
});

test('after the address chose one, "Continue" opens the other and "Start another project" gives an empty form', async (t) => {
  const m = await setup(t, '/setup?project=p1');
  await press(byText(rows(m)[0]!, 'button', 'Continue'));
  await m.settle();
  assert.equal(value(m, 'Name'), 'Garden');
  await press(byText(m.box, 'button', 'Start another project'));
  await m.settle();
  assert.equal(value(m, 'Name'), '');
  assert.equal(value(m, 'Where is the code?'), '');
  assert.deepEqual(writes(m), []);
});

// ---------- the cards on Loops ----------

test('each card on Loops links to its own project', async (t) => {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }], { initialEntries: ['/loops'] });
  const m = await mount(t, () => createElement(Later));
  const entry = (id: string, name: string) => ({
    project_id: id, name, stage: 'development', setup_state: 'setting_up', state: 'setting_up', machine: null, preset: '', goal: '', engineers_max: 0,
    reason: { code: 'loop_setting_up', tech: 'setting up · not started', plain: 'Being set up. Finish the setup, then start it.' },
  });
  // The second id has characters that must be encoded.
  m.net.on('GET /api/loops', () => ({ loops: [entry('p2', 'Garden'), entry('a&b #1', 'Recipes')] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: MACHINES } }));
  for (const id of ['p2', 'a%26b%20%231']) m.net.on(`GET /api/projects/${id}/loops`, () => ({ loops: [] }));
  await act(async () => { me(); show(true); });
  await m.settle();
  const links = (m.box.all() as Node_[]).filter((n) => n.nodeName === 'A' && n.textContent === 'Finish the setup');
  assert.deepEqual(links.map((a) => a.attributes.href), ['/setup?project=p2', '/setup?project=a%26b%20%231']);
});

// ---------- the project's page ----------

async function loop(t: TestContext, o: { setup?: string; rows?: number; unread?: boolean } = {}) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  const state = o.setup ?? 'setting_up';
  const row = (i: number) => ({
    id: i ? `l${i}` : 'p1', project_id: 'p1', name: `Loop ${i}`, job: 'build', wakes: 'continuous', wakes_arg: null, state: 'setting_up', asked: false,
    reason: { code: 'loop_setting_up', tech: 'setting up · not started', plain: 'Being set up. Finish the setup, then start it.' },
  });
  let answer: () => void = () => {};
  let waiting = o.unread ? 1 : 0;
  const released = new Promise<void>((done) => { answer = () => { waiting = 0; done(); }; });
  m.net.on('GET /api/loops', async () => {
    if (o.unread) await released;
    return { loops: [{ project_id: 'p1', name: 'App', setup_state: state, machine: 'This laptop' }] };
  });
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', setup_state: state, values: { ...RECIPES.values, machine_id: 'm1' } }], choices: { machines: MACHINES } }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: Array.from({ length: o.rows ?? 1 }, (_, i) => row(i)) }));
  m.net.on('GET /api/projects/p1/areas', () => ({ areas: [] }));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  const settle = screenSettler(m.box, { quietMs: 40, held: () => waiting });
  await act(async () => { me(); show(true); });
  await settle();
  return { ...m, settle, answer: () => answer() };
}

const links = (m: { box: Node_ }) => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'A' && n.textContent === 'Finish the setup');
const loopsSection = (m: { box: Node_ }) => (m.box.all() as Node_[]).find((n) => n.nodeName === 'SECTION'
  && (n.all() as Node_[]).some((h) => h.nodeName === 'H2' && h.textContent === 'Loops'))!;

test('an unfinished project has one link for the section, above the rows, not filled, also with three loops', async (t) => {
  for (const rows of [1, 3]) {
    await t.test(`${rows}`, async (t) => {
      const m = await loop(t, { rows });
      assert.equal(links(m).length, 1);
      assert.equal(links(m)[0]!.attributes.href, '/setup?project=p1');
      const inside = loopsSection(m).all() as Node_[];
      assert.ok(inside.indexOf(links(m)[0]!) > inside.findIndex((n) => n.nodeName === 'H2'));
      assert.ok(inside.indexOf(links(m)[0]!) < inside.findIndex((n) => n.nodeName === 'UL'));
      assert.equal(filled(m.box).includes(links(m)[0]!), false);
    });
  }
});

test('a finished project has no link', async (t) => {
  const m = await loop(t, { setup: 'ready' });
  assert.ok(loopsSection(m));
  assert.equal(links(m).length, 0);
});

test('no link while it is not yet known whether the setup is finished', async (t) => {
  const m = await loop(t, { unread: true });
  assert.ok(loopsSection(m));
  assert.equal(links(m).length, 0);
  await act(async () => m.answer());
  await m.settle();
  assert.equal(links(m).length, 1);
});
