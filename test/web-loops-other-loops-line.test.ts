// The line about a project's other loops says why a stopped one is off: ready to start, finished or not started yet. Only
// a loop somebody paused is called paused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { seedPresets } from '../server/presets-seed.ts';
import { createElement, find, mount } from './helpers/web-harness.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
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
const why = (id: string, code: Parameters<typeof words>[0], o: Partial<ProjectLoopEntry> = {}) => entry(id, 'Look after', { job: 'maintain', reason: words(code), ...o });

const THREE = [
  ['loop_stopped_ready', 'ready to start'],
  ['loop_finished', 'finished'],
  ['loop_setting_up', 'not started yet'],
] as const;
/** One loop of each of the seven kinds, in another order than the line names them. */
const SEVEN = [
  why('l1', 'loop_waits_release'), why('l2', 'loop_setting_up'), why('l3', 'loop_finished'), why('l4', 'loop_stopped_ready'),
  why('l5', 'loop_stopped_owner'), why('l6', 'loop_stopping', { state: 'stopping' }), why('l7', 'loop_running', { state: 'running' }),
];
const WHOLE = '7 more loops: 1 running, 1 stopping, 1 paused, 1 ready to start, 1 finished, 1 not started yet, 1 off until the first release';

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

for (const [code, said] of THREE) {
  test(`a loop with the reason ${code} is counted as ${said}, not as paused`, async (t) => {
    const m = await tab(t, [BUILD, why('l1', code)]);
    assert.ok(m.card().includes(`1 more loop: 1 ${said}`), m.card());
    assert.equal(m.card().includes('paused'), false);
  });
}

test('the line names all seven kinds in order, with the total', async (t) => {
  const m = await tab(t, [BUILD, ...SEVEN]);
  assert.ok(m.card().includes(WHOLE), m.card());
});

test('two loops of one kind are counted together', async (t) => {
  const m = await tab(t, [BUILD]);
  for (const [code, said] of THREE) {
    await m.read([BUILD, why('l1', code), why('l2', code)]);
    assert.ok(m.card().includes(`2 more loops: 2 ${said}`), m.card());
  }
});

test('a running or stopping loop with the reason loop_finished counts by its state', async (t) => {
  const m = await tab(t, [BUILD, why('l1', 'loop_finished', { state: 'running' }), why('l2', 'loop_finished', { state: 'stopping' })]);
  assert.ok(m.card().includes('2 more loops: 1 running, 1 stopping'), m.card());
  assert.equal(m.card().includes('finished'), false);
});

test('a loop the owner stopped, and one with a reason the page does not know, are paused', async (t) => {
  const unknown = why('l2', 'loop_stopped_owner', { reason: { ...words('loop_stopped_owner'), code: 'loop_reason_of_later' } });
  const m = await tab(t, [BUILD, why('l1', 'loop_stopped_owner'), unknown]);
  assert.ok(m.card().includes('2 more loops: 2 paused'), m.card());
});

test('a project set up as Maintained has Look after ready to start, as the server tells it', async (t) => {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine, stage: 'maintained' });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal((await s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
  const { loops } = (await s.call('GET', `/api/projects/${made.json.id}/loops`)).json as { loops: ProjectLoopEntry[] };
  assert.equal(loops.find((l) => l.name === 'Look after')?.reason.code, 'loop_stopped_ready');
});

for (const mode of ['simple', 'advanced'] as const) {
  test(`the line is the same in ${mode} mode and shows no code`, async (t) => {
    const m = await tab(t, [BUILD, ...SEVEN], mode);
    assert.ok(m.card().includes(WHOLE), m.card());
    assert.equal(m.card().includes('loop_'), false);
  });
}
