// A page reached by a link starts at its top; Back, Forward and a change of the same page leave the place alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, StrictMode, act, useState } from 'react';
import type { TestContext } from 'node:test';
import { createMemoryRouter } from 'react-router-dom';
import { Node_, byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';

const { AppRoutes, CATCH_ALL, RouterShell } = await import('../web/src/app/router.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const STORED = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null, name: 'App', machine_id: null, stage: 'development', owner_only_paths: [] };
const PROJECTS = ['p1', 'p2'];

async function app(t: TestContext, at = '/loops', strict = false, machines = [{ value: 'm1', label: 'Laptop' }]) {
  // What happened, in order: each move to the top, and what a page did to bring something of its own into sight.
  const seen: string[] = [];
  const calls: unknown[][] = [];
  t.mock.method(window, 'scrollTo', (...args: unknown[]) => { calls.push(args); seen.push('top'); });
  const router = createMemoryRouter(CATCH_ALL, { initialEntries: [at] });
  const shell = () => createElement(RouterShell, { router, children: createElement(AppRoutes) });
  // Nothing is drawn until the fake server has its answers, so the first page reads them.
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? shell() : null; }
  const m = await mount(t, () => createElement(strict ? StrictMode : Fragment, null, createElement(Later)));
  m.net.on('GET /api/loops', () => ({ loops: PROJECTS.map((id) => ({ project_id: id, name: id, stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: null, reason: words('loop_no_machine') })) }));
  m.net.on('GET /api/projects', () => ({ projects: PROJECTS.map((id) => ({ id, setup_state: 'ready', values: STORED })), choices: { machines } }));
  m.net.on('GET /api/providers', () => ({ providers: [], people: 0 }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  m.net.on('GET /api/presets', () => ({ presets: [] }));
  for (const id of PROJECTS) {
    m.net.on(`GET /api/projects/${id}/loops`, () => ({ loops: [{ id, project_id: id, name: 'Build', job: 'build', wakes: 'continuous', wakes_arg: null, state: 'stopped', asked: false, reason: { code: 'loop_no_machine', tech: 'No machine.', plain: 'No machine is chosen.' } }] }));
    m.net.on(`GET /api/projects/${id}/rules`, () => ({ rules: [] }));
    m.net.on(`GET /api/projects/${id}/people`, () => ({ people: [], choices: { providers: [] } }));
    m.net.on(`GET /api/projects/${id}/areas`, () => ({ areas: [] }));
    m.net.on(`GET /api/loops/${id}/settings`, () => ({ values: { preset_id: 'small', goal: 'steady', engineers_max: 2 }, choices: { presets: [{ value: 'small', label: 'Small team' }] } }));
  }
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  const go = async (to: string | number, state?: unknown) => { await act(async () => { await router.navigate(to as string, { state }); }); await m.settle(); };
  const follow = async (href: string) => {
    await press(find(m.box, (n) => n.nodeName === 'A' && n.attributes.href === href));
    await m.settle();
  };
  return { ...m, seen, calls, go, follow, path: () => router.state.location.pathname };
}

test('opening the first page moves nothing', async (t) => {
  for (const at of ['/loops', '/loop/p1/team']) {
    const m = await app(t, at);
    assert.equal(m.path(), at);
    assert.deepEqual(m.calls, []);
  }
});

test('a link to another page moves to the top once', async (t) => {
  const m = await app(t);
  await m.follow('/loop/p1');
  assert.equal(m.path(), '/loop/p1');
  assert.deepEqual(m.calls, [[0, 0]]);
  await m.follow('/loop/p1/team');
  assert.equal(m.path(), '/loop/p1/team');
  assert.deepEqual(m.calls, [[0, 0], [0, 0]]);
});

test('Back and Forward are left to the browser', async (t) => {
  const m = await app(t);
  await m.follow('/loop/p1');
  await m.follow('/loop/p1/team');
  m.calls.length = 0;
  for (const [step, path] of [[-1, '/loop/p1'], [-1, '/loops'], [1, '/loop/p1'], [1, '/loop/p1/team']] as const) {
    await m.go(step);
    assert.equal(m.path(), path);
  }
  assert.deepEqual(m.calls, []);
});

test('a change of only the query, the hash or the state moves nothing', async (t) => {
  const m = await app(t, '/loop/p1');
  await m.go('/loop/p1?show=all');
  await m.go('/loop/p1?show=all#loops');
  await m.go('/loop/p1?show=all#loops', { from: 'here' });
  assert.deepEqual(m.calls, []);
});

test('the same page of another project is another page', async (t) => {
  const m = await app(t, '/loop/p1/team');
  await m.go('/loop/p2/team');
  assert.deepEqual(m.calls, [[0, 0]]);
});

test('after Choose a machine the move to the top comes first and the machine list keeps the keyboard', async (t) => {
  const m = await app(t, '/loop/p1');
  const field = () => {
    const label = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === 'Runs on');
    return label && find(m.box, (n) => n.attributes.id === (label.attributes.for ?? props(label).htmlFor));
  };
  const real = Node_.prototype.focus;
  t.mock.method(Node_.prototype, 'focus', function (this: Node_) {
    if (this.nodeName === 'SELECT' && this === field()) m.seen.push('field');
    real.call(this);
  });
  // An earlier visit, so that the second one draws the list at once, in the same step as the page.
  await m.follow('/loop/p1/settings');
  await m.follow('/loop/p1');
  m.seen.length = 0;
  await press(byText(m.box, 'button', 'Choose a machine'));
  await m.settle();
  assert.equal(m.path(), '/loop/p1/settings');
  assert.deepEqual(m.seen, ['top', 'field']);
  assert.ok((document.activeElement as unknown) === field(), 'the machine list has the keyboard');
});

test('when React runs effects twice, one press still makes one move', async (t) => {
  const m = await app(t, '/loops', true);
  assert.deepEqual(m.calls, []);
  await m.follow('/loop/p1');
  assert.deepEqual(m.calls, [[0, 0]]);
});

test('Add a machine on a card: the move to the top comes first, so the section brought into sight stays there', async (t) => {
  const m = await app(t, '/loops', false, []); // no computer has joined, so the card offers the way to add one
  t.mock.method(Node_.prototype, 'scrollIntoView', () => { m.seen.push('into sight'); });
  await press(byText(m.box, 'button', 'Go to "Add a machine"'));
  await m.settle();
  assert.equal(m.path(), '/loops/machines');
  assert.deepEqual(m.seen, ['top', 'into sight']);
});
