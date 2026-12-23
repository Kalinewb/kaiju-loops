// Stop on Loops and Pause on a project's page while the loop's computer is away: the message is the server's plain
// reason, not a promise that the started tasks are being finished. Undo is offered and takes that change back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { loop, button, posts } from './helpers/web-loop.ts';
import { words } from '../shared/words.ts';
import type { LoopEntry, ProjectLoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');

const AWAY = words('loop_stopping_away', { machineName: 'Laptop', since: '14:00' });
const USUAL = words('loop_stopping');

type Reply = Pick<LoopEntry, 'state' | 'reason'>;
const answer = (reply: object) => new Response(JSON.stringify(reply), { status: 200, headers: { 'x-change-id': 'c1' } });
const RUNNING = words('loop_running', { engineers: 2 });

/** Loops, after Stop was pressed and the server answered `reply`. */
async function loopsStop(t: TestContext, reply: Reply) {
  const entry: LoopEntry = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'running', engineers_max: 2, machine: 'Laptop', reason: RUNNING };
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [entry] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('POST /api/loops/p1/stop', () => answer({ ...entry, ...reply }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  await press(byText(m.box as Node_, 'button', 'Stop')); await m.settle();
  return { view: () => m.view(), undo: async () => { await press(byText(m.box as Node_, 'button', 'Undo')); await m.settle(); return posts(m).at(-1)!.path; } };
}

/** A project's page, after Pause was pressed and the server answered `reply`. */
async function projectPause(t: TestContext, reply: Reply) {
  const entry: ProjectLoopEntry = {
    id: 'p1', project_id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, state: 'running',
    limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: RUNNING,
  };
  const m = await loop(t, []);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'running', reason: RUNNING }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [entry] }));
  m.net.on('POST /api/project-loops/p1/stop', () => answer({ ...entry, ...reply }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
  await press(button(m, 'Pause: Build')); await m.settle();
  return { view: () => m.view(), undo: async () => { await press(button(m, 'Undo')); await m.settle(); return posts(m).at(-1)!.path; } };
}

const SCREENS = [
  { where: 'Loops', press: loopsStop, name: 'Notch', usual: 'Notch is stopping. It finishes what it has started.', done: 'Notch is stopped.' },
  { where: 'a project\'s page', press: projectPause, name: 'Build', usual: 'Build is pausing. It finishes what it has started.', done: 'Build is paused.' },
];

for (const s of SCREENS) {
  test(`${s.where}: with the computer away the message is the reason, and Undo takes the change back`, async (t) => {
    const p = await s.press(t, { state: 'stopping', reason: AWAY });
    assert.ok(p.view().includes(`${s.name}: ${AWAY.plain}`), p.view());
    assert.equal(p.view().includes('It finishes what it has started'), false);
    assert.equal(await p.undo(), '/api/undo/c1');
  });

  test(`${s.where}: stopping with the usual reason keeps the usual sentence`, async (t) => {
    const p = await s.press(t, { state: 'stopping', reason: USUAL });
    assert.ok(p.view().includes(s.usual), p.view());
  });

  test(`${s.where}: a loop that has stopped is said to be stopped`, async (t) => {
    const p = await s.press(t, { state: 'stopped', reason: words('loop_stopped_owner') });
    assert.ok(p.view().includes(s.done), p.view());
    assert.equal(p.view().includes('It finishes what it has started'), false);
  });
}
