// The Loops tab counts a loop that waits for the first release as that, not as paused: nobody paused it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const entry = (id: string, name: string, o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: words('loop_stopped_owner'), ...o,
});
const BUILD = entry('p1', 'Build', { state: 'running', reason: words('loop_running') });
const waits = (id: string, o: Partial<ProjectLoopEntry> = {}) => entry(id, 'Look after', { job: 'maintain', reason: words('loop_waits_release'), ...o });
const ONE = '1 more loop: 1 off until the first release';

/** The Loops tab with one project; `read` gives the project new loops and has the list read again. */
async function tab(t: TestContext, loops: ProjectLoopEntry[], mode: 'simple' | 'advanced' = 'simple') {
  let list = loops;
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router })));
  const card = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: words('loop_running') };
  m.net.on('GET /api/loops', () => ({ loops: [card] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: list }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); await router.navigate('/loops'); });
  await m.settle();
  return {
    card: () => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'loop-p1')!.textContent,
    read: async (next: ProjectLoopEntry[]) => { list = next; await act(async () => markStale()); await m.settle(); },
  };
}

test('a loop that waits for the first release is not called paused, and counts as running once started', async (t) => {
  const m = await tab(t, [BUILD, waits('l1')]);
  assert.ok(m.card().includes(ONE), m.card());
  assert.equal(m.card().includes('paused'), false);
  await m.read([BUILD, waits('l1', { state: 'running', reason: words('loop_running') })]);
  assert.ok(m.card().includes('1 more loop: 1 running'), m.card());
  assert.equal(m.card().includes('first release'), false);
});

test('the line names running, stopping, paused and waiting loops in that order, with the total', async (t) => {
  const m = await tab(t, [BUILD, waits('l1'), entry('l2', 'Look around'), entry('l3', 'Look back', { state: 'stopping' }), entry('l4', 'Look up', { state: 'running' })]);
  assert.ok(m.card().includes('4 more loops: 1 running, 1 stopping, 1 paused, 1 off until the first release'), m.card());
});

test('two waiting loops are counted together', async (t) => {
  const m = await tab(t, [BUILD, waits('l1'), waits('l2')]);
  assert.ok(m.card().includes('2 more loops: 2 off until the first release'), m.card());
});

test('a running or stopping loop counts by its state, whatever its reason', async (t) => {
  const m = await tab(t, [BUILD, waits('l1', { state: 'running' }), waits('l2', { state: 'stopping' })]);
  assert.ok(m.card().includes('2 more loops: 1 running, 1 stopping'), m.card());
  assert.equal(m.card().includes('first release'), false);
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`the line is the same in ${mode} mode and shows no code`, async (t) => {
    const m = await tab(t, [BUILD, waits('l1')], mode);
    assert.ok(m.card().includes(ONE), m.card());
    assert.equal(m.card().includes('loop_waits_release'), false);
  });
}
