// "Add a project" with projects still being set up: the open one is named, another can be started from nothing without
// touching the earlier one, and with several the owner chooses which to go on with.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, dialogs, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { SetupScreen } = await import('../web/src/screens/setup/SetupScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

interface Draft { id: string; name: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown> }
const draft = (id: string, values: Record<string, unknown>): Draft => ({ id, name: String(values.name ?? 'New project'), setup_state: 'setting_up', values: { stage: 'development', ...values } });
const RECIPES = draft('p1', { name: 'Recipes', repo_url: '/srv/recipes' });
const GARDEN = draft('p2', { name: 'Garden', repo_url: '/srv/garden' });
const NAMELESS = draft('p3', { name: 'New project' });
const IDEA = 'A shared shopping list for the whole family that works without a connection';

async function page(t: TestContext, o: { drafts?: Draft[]; view?: 'guided' | 'all' } = {}) {
  const projects = structuredClone(o.drafts ?? []);
  const router = createMemoryRouter([{ path: '/setup', element: createElement(SetupScreen) }], { initialEntries: ['/setup'] });
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement('div', null, createElement(RouterProvider, { router }), createElement(ToastHost)) : null; }
  const m: Mounted = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects', () => ({ projects: structuredClone(projects), choices: { machines: [{ value: 'm1', label: 'This laptop' }] } }));
  m.net.on('GET /api/projects/p3/start-talk', () => ({ state: 'none', idea: IDEA, answered: [], questions: [], summary: null, failure: null, cost_usd: 0 }));
  m.net.on('POST /api/projects', (body) => {
    const made = draft('new', body as Record<string, unknown>);
    projects.unshift(made);
    return new Response(JSON.stringify(made), { status: 201, headers: { 'x-change-id': 'c1' } });
  });
  for (const id of ['p1', 'p2', 'p3', 'new']) {
    m.net.on(`PATCH /api/projects/${id}`, (body) => {
      const p = projects.find((x) => x.id === id);
      if (!p) return json(404, { error: 'Gone.' });
      Object.assign(p.values, body);
      return new Response(JSON.stringify(p), { status: 200, headers: { 'x-change-id': 'c2' } });
    });
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: o.view ?? 'all' }); show(true); });
  await m.settle();
  return Object.assign(m, { projects });
}

const nodes = (m: Mounted) => m.box.all() as Node_[];
const buttons = (m: Mounted, label: string) => nodes(m).filter((n) => n.nodeName === 'BUTTON' && n.textContent === label);
const click = async (m: Mounted, button: Node_ | undefined) => { await press(button); await m.settle(); };
const rows = (m: Mounted) => nodes(m).filter((n) => n.nodeName === 'LI' && /Continue/.test(n.textContent));
const box = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
};
const value = (m: Mounted, label: string) => props(box(m, label)).value;
const type = async (m: Mounted, label: string, text: string) => { const c = box(m, label); await act(async () => props(c).onChange({ target: { value: text }, currentTarget: c })); };
const leave = async (m: Mounted, label: string) => { const c = box(m, label); await act(async () => props(c).onBlur({ target: c })); await m.settle(); };
const writes = (m: Mounted) => m.net.sent.filter((s) => s.method !== 'GET' && s.path.startsWith('/api/projects'));

test('one unfinished project: it is opened, named in one line, and another can be started', async (t) => {
  const m = await page(t, { drafts: [RECIPES] });
  assert.match(m.view(), /You are still setting up Recipes\./);
  assert.equal(buttons(m, 'Start another project').length, 1);
  assert.equal(rows(m).length, 0, 'one project is not a list');
  assert.equal(value(m, 'Name'), 'Recipes');
});

for (const view of ['all', 'guided'] as const) {
  test(`${view}: after "Start another project" the form is empty and the first change makes a second project`, async (t) => {
    const m = await page(t, { drafts: [RECIPES], view });
    await click(m, buttons(m, 'Start another project')[0]);
    assert.equal(value(m, 'Where is the code?'), '');
    assert.equal(buttons(m, 'Start another project').length, 0, 'this is the other project');
    assert.deepEqual(rows(m).map((r) => /Recipes/.test(r.textContent)), [true], 'the earlier one can be taken up again');
    assert.deepEqual(writes(m), [], 'starting over alone makes nothing');
    await act(async () => markStale('loops'));
    await m.settle();
    assert.equal(value(m, 'Where is the code?'), '', 'the choice holds when the list is read again');

    await type(m, 'Where is the code?', '/srv/second');
    await leave(m, 'Where is the code?');
    assert.deepEqual(writes(m).map((w) => [w.method, w.path, w.body]), [['POST', '/api/projects', { repo_url: '/srv/second' }]]);
    assert.equal(value(m, 'Where is the code?'), '/srv/second');
    assert.equal(rows(m).length, 2, 'both are listed, newest first');
    assert.match(rows(m)[0]!.textContent, /\/srv\/second/);
    assert.match(rows(m)[1]!.textContent, /Recipes/);
    assert.deepEqual(m.projects.find((p) => p.id === 'p1'), RECIPES, 'the first is untouched');
    assert.equal(dialogs(m.box).length, 0);
  });
}

test('two unfinished projects are both listed, and "Continue" opens the chosen one with its values', async (t) => {
  const m = await page(t, { drafts: [GARDEN, RECIPES] });
  assert.equal(rows(m).length, 2);
  assert.match(rows(m)[0]!.textContent, /Garden/);
  assert.match(rows(m)[1]!.textContent, /Recipes/);
  assert.equal(value(m, 'Name'), 'Garden');
  await click(m, byText(rows(m)[1]!, 'button', 'Continue'));
  assert.equal(value(m, 'Name'), 'Recipes');
  assert.equal(value(m, 'Where is the code?'), '/srv/recipes');
  assert.deepEqual(writes(m), []);
  await type(m, 'Name', 'Cookbook');
  await leave(m, 'Name');
  assert.deepEqual(writes(m).map((w) => [w.method, w.path, w.body]), [['PATCH', '/api/projects/p1', { name: 'Cookbook' }]]);
  assert.equal(value(m, 'Name'), 'Cookbook');
});

test('what is typed and not saved does not move to the project that is opened', async (t) => {
  const m = await page(t, { drafts: [GARDEN, RECIPES] });
  await type(m, 'Name', 'Half typed');
  await click(m, byText(rows(m)[1]!, 'button', 'Continue'));
  assert.equal(value(m, 'Name'), 'Recipes');
});

test('"Continue" on the open project keeps what is typed', async (t) => {
  const m = await page(t, { drafts: [GARDEN, RECIPES] });
  await type(m, 'Name', 'Half typed');
  await click(m, byText(rows(m)[0]!, 'button', 'Continue'));
  assert.equal(value(m, 'Name'), 'Half typed');
});

test('a project with no name is named by the first words of its idea', async (t) => {
  const m = await page(t, { drafts: [NAMELESS] });
  assert.match(m.view(), /You are still setting up “A shared shopping list for the whole family…”\./);
});

test('no unfinished project: neither the line nor the list is shown', async (t) => {
  for (const drafts of [[], [{ ...RECIPES, setup_state: 'ready' as const }]]) {
    const m = await page(t, { drafts });
    assert.doesNotMatch(m.view(), /still setting up|still being set up/i);
    assert.equal(buttons(m, 'Start another project').length + buttons(m, 'Continue').length, 0);
  }
});
