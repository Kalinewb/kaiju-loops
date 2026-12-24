// Loops: a pressed Start, Stop or "Runs on" leaves the page once the list says what it did. The keyboard goes to the next
// step of the same card, stays where the person has moved it, and does not move when nothing left.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { page } from './helpers/web-page.ts';
import { until } from './helpers/settle.ts';
import type { LoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { refreshAll } = await import('../web/src/lib/resource.ts');

const REASON = { code: 'loop_stopped_ready', tech: 'stopped', plain: 'Stopped: ready to start.' };
const entry = (id: string, name: string, o: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: id, name, stage: 'development', setup_state: 'ready', state: 'stopped', engineers_max: 2, machine: 'Laptop', reason: REASON, ...o,
});

/** Two projects: "Other" comes first, so that a keyboard handed to the wrong card shows. `p2` is the one acted on. */
async function loops(t: TestContext, o: Partial<LoopEntry>, other: Partial<LoopEntry> = {}) {
  const world = { list: [entry('p1', 'Other', other), entry('p2', 'Notch', o)] };
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const me = { user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'guided' } as const;
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { me });
  (await import('../web/src/lib/me.ts')).setMe(me);
  m.net.on('GET /api/loops', () => ({ loops: world.list }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  const card = () => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === 'loop-p2')!;
  /** The server now lists the project like this. */
  const listed = async (now: Partial<LoopEntry>) => {
    world.list = [world.list[0], entry('p2', 'Notch', { ...o, ...now })];
    await act(async () => { refreshAll(); });
    await m.settle();
  };
  /** The answer to `key` is held back; the returned function sends it, and the list reads `now`. */
  const hold = (key: string) => {
    let answer!: (r: Response) => void;
    m.net.on(key, () => new Promise<Response>((done) => { answer = done; }));
    return async (now: Partial<LoopEntry> | null, status = 200) => {
      if (now) world.list = [world.list[0], entry('p2', 'Notch', { ...o, ...now })];
      await act(async () => { answer(json(status, status === 200 ? entry('p2', 'Notch', now ?? {}) : { error: 'No.' })); });
      await m.settle();
    };
  };
  return { m, world, card, listed, hold, button: (label: string) => byText(card(), 'button', label), heading: () => byText(card(), 'h2', 'Notch')! };
}

const has = (node: Node_ | undefined, what: string) => {
  assert.ok(node, `${what} is on the card`);
  assert.ok(page.activeElement === node, `the keyboard is on ${what}`);
};
/** What a browser does to a focused control that is disabled. */
const blur = () => { page.activeElement = page.body; };
const choose = async (card: Node_) => {
  const select = find(card, (n) => n.nodeName === 'SELECT')!;
  await act(async () => { (select as any).focus(); props(select).onChange({ target: { value: 'm1' }, currentTarget: select }); });
};

test('after Start the same card\'s Stop has the keyboard', async (t) => {
  const s = await loops(t, {});
  const answer = s.hold('POST /api/loops/p2/start');
  await press(s.button('Start'));
  blur();
  await answer({ state: 'running' });
  await until(() => !s.button('Start'), 'Start gone');
  has(s.button('Stop'), 'Stop');
});

test('after Stop the same card\'s Start has the keyboard', async (t) => {
  const s = await loops(t, { state: 'running' });
  const answer = s.hold('POST /api/loops/p2/stop');
  await press(s.button('Stop'));
  blur();
  await answer({ state: 'stopped' });
  await until(() => !s.button('Stop'), 'Stop gone');
  has(s.button('Start'), 'Start');
});

test('a list that changes before the answer still ends on the next step', async (t) => {
  const s = await loops(t, {});
  const answer = s.hold('POST /api/loops/p2/start');
  await press(s.button('Start'));
  blur();
  // Not `listed`: that waits for every request, and the answer is still held back.
  s.world.list = [s.world.list[0], entry('p2', 'Notch', { state: 'running' })];
  await act(async () => { refreshAll(); });
  await until(() => !s.button('Start'), 'Start gone');
  await answer({ state: 'running' });
  has(s.button('Stop'), 'Stop');
});

test('a Stop that leaves the loop stopping keeps the keyboard on Stop now, and it goes to Start once stopped', async (t) => {
  const s = await loops(t, { state: 'running' });
  const answer = s.hold('POST /api/loops/p2/stop');
  await press(s.button('Stop'));
  blur();
  await answer({ state: 'stopping' });
  has(s.button('Stop now'), 'Stop now');
  await s.listed({ state: 'stopped' });
  has(s.button('Start'), 'Start');
});

test('after choosing a machine for a ready project Start has the keyboard', async (t) => {
  const s = await loops(t, { machine: null });
  const answer = s.hold('PATCH /api/projects/p2');
  await choose(s.card());
  blur();
  await answer({ machine: 'Laptop' });
  has(s.button('Start'), 'Start');
});

test('after choosing a machine for an unfinished setup "Finish the setup" has the keyboard', async (t) => {
  const s = await loops(t, { machine: null, setup_state: 'setting_up', state: 'setting_up' });
  const answer = s.hold('PATCH /api/projects/p2');
  await choose(s.card());
  blur();
  await answer({ machine: 'Laptop' });
  has(byText(s.card(), 'a', 'Finish the setup'), 'Finish the setup');
});

test('with no next step the card\'s heading has the keyboard', async (t) => {
  const s = await loops(t, { state: 'running' });
  const answer = s.hold('POST /api/loops/p2/stop');
  await press(s.button('Stop'));
  await answer({ state: 'stopped', machine: null });
  assert.equal(s.heading().attributes.tabindex, '-1');
  has(s.heading(), 'the heading');
});

test('a keyboard that has moved on stays there', async (t) => {
  const s = await loops(t, {});
  const answer = s.hold('POST /api/loops/p2/start');
  await press(s.button('Start'));
  const elsewhere = byText(s.m.box, 'a', 'Add a project')!;
  (elsewhere as any).focus();
  await answer({ state: 'running' });
  await until(() => !s.button('Start'), 'Start gone');
  assert.ok(page.activeElement === elsewhere);
});

test('a refusal moves nothing', async (t) => {
  const s = await loops(t, {});
  const answer = s.hold('POST /api/loops/p2/start');
  const start = s.button('Start')!;
  await press(start);
  blur();
  await answer(null, 409);
  assert.ok(s.button('Start') === start);
  has(start, 'Start');
});
