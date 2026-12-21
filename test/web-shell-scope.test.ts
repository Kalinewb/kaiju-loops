// The project select in the top bar: it lists the real projects, keeps the choice per device, and shows no ids.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryRouter } from 'react-router-dom';
import { createElement, find, mount, props, store } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { act } from 'react';
import type { TestContext } from 'node:test';

const { App } = await import('../web/src/app/App.tsx');
const { RouterShell, CATCH_ALL } = await import('../web/src/app/router.tsx');
const { ErrorBoundary } = await import('../web/src/app/error-screen.tsx');

const app = (t: TestContext, opts: Parameters<typeof mount>[2] = {}) =>
  mount(t, () => createElement(RouterShell, { router: createMemoryRouter(CATCH_ALL, { initialEntries: ['/now'] }), children: createElement(ErrorBoundary, { children: createElement(App) }) }), opts);

const project = (id: string, name: string) => ({ id, setup_state: 'ready', values: { name } });
const TWO = { projects: [project('p-zeta-77', 'Zeta'), project('p-alpha-11', 'Alpha')], choices: { machines: [] } };
const withProjects = (m: Mounted) => m.net.on('GET /api/projects', () => TWO);
const select = (m: Mounted) => find(m.box, (n) => n.nodeName === 'SELECT' && n.attributes['aria-label'] === 'Project')!;
const options = (m: Mounted) => (select(m).all() as Node_[]).filter((n) => n.nodeName === 'OPTION').map((n) => n.textContent);
const shown = (m: Mounted) => props(select(m)).value;

// The first mount reads the list before the server answer is set, so each test sets its answer first and mounts through a loader.
async function appWith(t: TestContext, answer: () => Response | object, saved?: Record<string, string>) {
  const m = await app(t, { saved });
  m.net.on('GET /api/projects', answer);
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
  return m;
}

test('with two projects the options are All projects and the names in name order', async (t) => {
  const m = await appWith(t, () => TWO);
  assert.deepEqual(options(m), ['All projects', 'Alpha', 'Zeta']);
  assert.equal(shown(m), 'all');
});

test('choosing a project stores it, and a second mount shows it chosen', async (t) => {
  const m = await appWith(t, () => TWO);
  await act(async () => { props(select(m)).onChange({ target: { value: 'p-zeta-77' }, currentTarget: select(m) }); });
  assert.equal(store.get('vibmngr-project'), 'p-zeta-77');
  assert.equal(shown(m), 'p-zeta-77');
  const saved = { 'vibmngr-project': store.get('vibmngr-project')! };
  const second = await appWith(t, () => TWO, saved);
  assert.equal(shown(second), 'p-zeta-77');
});

test('a stored project that is not in the list shows All projects, and the hook answers all', async (t) => {
  const m = await appWith(t, () => TWO, { 'vibmngr-project': 'p-gone-00' });
  assert.equal(shown(m), 'all');
  const { useScope } = await import('../web/src/lib/scope.ts');
  let seen = '';
  const Probe = () => { seen = useScope()[0]; return null; };
  const probe = await mount(t, () => createElement(Probe, {}), { saved: { 'vibmngr-project': 'p-gone-00' } });
  probe.net.on('GET /api/projects', () => TWO);
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await probe.settle();
  assert.equal(seen, 'all');
});

test('with the list answering 404 there is exactly one option', async (t) => {
  const m = await app(t);
  assert.deepEqual(options(m), ['All projects']);
  const bad = await appWith(t, () => new Response('{}', { status: 404 }), { 'vibmngr-project': 'p-zeta-77' });
  assert.deepEqual(options(bad), ['All projects']);
  assert.equal(shown(bad), 'all');
});

test('no project id is visible as text in Simple mode', async (t) => {
  const m = await appWith(t, () => TWO);
  assert.equal(/p-zeta-77|p-alpha-11/.test(m.view()), false);
});
