// Start on Loops and on a project's page while the loop's computer is away: the message is the server's plain reason,
// not that the loop is running. On Loops the button of a stopping loop reads 'Stop now' and stays the same button.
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
const { markStale } = await import('../web/src/lib/resource.ts');

const AWAY = words('loop_machine_away', { machineName: 'Laptop', since: '14:00' });
const RUNNING = words('loop_running', { engineers: 2 });
const STOPPED = words('loop_stopped_owner');

type Reply = Pick<LoopEntry, 'state' | 'reason'>;
const answer = (reply: object) => new Response(JSON.stringify(reply), { status: 200, headers: { 'x-change-id': 'c1' } });

/** Loops with one loop, which the test may change before the list is read again. */
async function loops(t: TestContext, first: Reply) {
  const entry: LoopEntry = { project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', engineers_max: 2, machine: 'Laptop', ...first };
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: [{ ...entry }] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [] } }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  const find = (name: string) => byText(m.box as Node_, 'button', name);
  return { m, entry, find };
}

/** Loops, after Start was pressed and the server answered `reply`. */
async function loopsStart(t: TestContext, reply: Reply) {
  const { m, entry, find } = await loops(t, { state: 'stopped', reason: STOPPED });
  m.net.on('POST /api/loops/p1/start', () => answer({ ...entry, ...reply }));
  await press(find('Start')); await m.settle();
  return { view: () => m.view(), undo: async () => { await press(find('Undo')); await m.settle(); return posts(m).at(-1)!.path; } };
}

/** A project's page, after Start was pressed and the server answered `reply`. */
async function projectStart(t: TestContext, reply: Reply) {
  const entry: ProjectLoopEntry = {
    id: 'p1', project_id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped',
    limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: STOPPED,
  };
  const m = await loop(t, []);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: STOPPED }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [entry] }));
  m.net.on('POST /api/project-loops/p1/start', () => answer({ ...entry, ...reply }));
  m.net.on('POST /api/undo/c1', () => ({ ok: true }));
  await act(async () => markStale());
  await m.settle();
  await press(button(m, 'Start: Build')); await m.settle();
  return { view: () => m.view(), undo: async () => { await press(button(m, 'Undo')); await m.settle(); return posts(m).at(-1)!.path; } };
}

const SCREENS = [
  { where: 'Loops', press: loopsStart, name: 'Notch' },
  { where: 'a project\'s page', press: projectStart, name: 'Build' },
];

for (const s of SCREENS) {
  test(`${s.where}: Start with the computer away says the reason, and Undo takes the change back`, async (t) => {
    const p = await s.press(t, { state: 'running', reason: AWAY });
    assert.ok(p.view().includes(`${s.name}: ${AWAY.plain}`), p.view());
    assert.equal(p.view().includes(`${s.name} is running.`), false);
    assert.equal(await p.undo(), '/api/undo/c1');
  });

  test(`${s.where}: Start with the usual reason still says it is running`, async (t) => {
    const p = await s.press(t, { state: 'running', reason: RUNNING });
    assert.ok(p.view().includes(`${s.name} is running.`), p.view());
  });
}

test('Loops: a stopping loop has Stop now, which sends the stop and says it is stopped, with Undo', async (t) => {
  const { m, entry, find } = await loops(t, { state: 'stopping', reason: words('loop_stopping') });
  m.net.on('POST /api/loops/p1/stop', () => answer({ ...entry, state: 'stopped', reason: STOPPED }));
  assert.ok(!find('Stop'), 'no Stop');
  await press(find('Stop now')); await m.settle();
  assert.deepEqual(posts(m).map((s) => s.path), ['/api/loops/p1/stop']);
  assert.ok(m.view().includes('Notch is stopped.'), m.view());
  assert.ok(find('Undo'), 'Undo');
});

test('Loops: the keyboard stays on the button when a running loop becomes stopping', async (t) => {
  const { m, entry, find } = await loops(t, { state: 'running', reason: RUNNING });
  const stop = find('Stop') as unknown as HTMLElement;
  stop.focus();
  assert.ok(document.activeElement === stop, 'focused');
  Object.assign(entry, { state: 'stopping', reason: words('loop_stopping') });
  await act(async () => markStale());
  await m.settle();
  assert.equal(stop.textContent!.trim(), 'Stop now');
  assert.ok(find('Stop now') as unknown === stop, 'the same button');
  assert.ok(document.activeElement === stop, 'still focused');
});
