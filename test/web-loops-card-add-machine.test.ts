// A card on Loops that has no machine to choose offers the way to 'Add a machine'. A press goes to the machines page,
// where the line for the new computer is opened at once, with the keyboard in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { Node_, byText, createElement, dialogs, filled, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted } from './helpers/web-harness.ts';
import type { LoopEntry } from '../shared/loops.ts';
import { words } from '../shared/words.ts';

const { LoopsScreen, MachinesScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { Machines } = await import('../web/src/screens/loops/Machines.tsx');
const { markStale } = await import('../web/src/lib/resource.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const GO = 'Go to "Add a machine"';
const NONE_JOINED = 'No machine has joined yet. Add one, then choose it here.';
const LAPTOP = { value: 'm1', label: 'This laptop' };

const loop = (id: string, name: string, machine: string | null = null): LoopEntry =>
  ({ project_id: id, name, stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine, reason: words('loop_no_machine') });
const CARDS = [loop('p1', 'Notch'), loop('p2', 'Thing'), loop('p3', 'Housed', 'Server')];
const listed = (machines: typeof LAPTOP[]) => ({ projects: [], choices: { machines } });

/** `pending`: the list of machines is not answered yet, so the page cannot settle; it is given a moment instead. */
async function openLoops(t: TestContext, projects: () => Response | object | Promise<Response>, pending = false) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '/loops/machines', element: createElement(MachinesScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on('GET /api/loops', () => ({ loops: CARDS }));
  m.net.routes.set('GET /api/projects', projects);
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode: 'simple', setup: 'all' }); await router.navigate('/loops'); });
  if (pending) await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  else await m.settle();
  return Object.assign(m, { router, go: async (path: string) => { await act(async () => { await router.navigate(path); }); await m.settle(); } });
}

const card = (m: Mounted, id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === `loop-${id}`)!;
const go = (m: Mounted, id: string) => byText(card(m, id), 'button', GO);
const anyGo = (m: Mounted) => byText(m.box, 'button', GO);
const addButton = (m: Mounted) => byText(m.box, 'button', 'Add a machine')!;
const heading = (m: Mounted) => find(m.box, (n) => n.attributes.id === 'machines-heading')!;
const active = () => (globalThis as any).document.activeElement;

/** Records which parts of the page were brought into sight. */
function sighted(t: TestContext) {
  const seen: Node_[] = [];
  t.mock.method(Node_.prototype, 'scrollIntoView', function (this: Node_) { seen.push(this); });
  return seen;
}

test('each card without a machine has the button, described by its own heading', async (t) => {
  const m = await openLoops(t, () => listed([]));
  for (const id of ['p1', 'p2']) {
    assert.ok(card(m, id).textContent.includes(NONE_JOINED), m.view());
    const button = go(m, id);
    assert.ok(button, m.view());
    assert.equal(button.attributes['aria-describedby'], `loop-${id}`);
    assert.equal(button.attributes['data-variant'], 'plain');
  }
  assert.equal(go(m, 'p3'), undefined, 'a card with a machine has no button');
  assert.equal(dialogs(m.box).length, 0);
  assert.equal(filled(m.box).length, 1);
});

const line = (m: Mounted) => find(m.box, (n) => n.nodeName === 'INPUT' && n.attributes['aria-label'] === 'The line to run on the new computer')!;
const JOINED = () => json(201, { code: 'abc123', expiresAt: Date.now() + 600_000, command: 'join', note: 'Run this.' });

test('a press opens the machines page, brings Add a machine into sight and puts the keyboard in the line', async (t) => {
  const seen = sighted(t);
  const m = await openLoops(t, () => listed([]));
  m.net.on('POST /api/machines/join-code', JOINED);
  for (const id of ['p1', 'p2']) {
    await m.go('/loops');
    await press(go(m, id));
    await m.settle();
    assert.equal(m.router.state.location.pathname, '/loops/machines');
    assert.ok(active() === line(m), 'the line has the keyboard');
    assert.ok(seen.at(-1) === addButton(m), 'Add a machine is brought into sight');
  }
  assert.deepEqual(m.net.sent.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path}`), ['POST /api/machines/join-code', 'POST /api/machines/join-code'], 'one code for each press');
  assert.equal(dialogs(m.box).length, 0);
});

test('while a join code is being made, the section asked to show Add a machine gives its heading the keyboard', async (t) => {
  const seen = sighted(t);
  const place: { current: { show: () => void } | null } = { current: null };
  const m = await mount(t, () => createElement(Machines, { placeRef: place }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  await act(async () => { markStale(); });
  await m.settle();
  let answer!: (r: Response) => void;
  m.net.routes.set('POST /api/machines/join-code', () => new Promise<Response>((r) => { answer = r; }));
  await press(addButton(m));
  assert.equal(props(addButton(m)).disabled, true);
  await act(async () => { place.current!.show(); });
  assert.ok(active() === heading(m), 'the heading has the keyboard');
  assert.ok(seen.at(-1) === heading(m), 'the heading is brought into sight');
  assert.equal(heading(m).attributes.tabindex, '-1');
  assert.equal(m.net.sent.filter((s) => s.method === 'POST').length, 1);

  await act(async () => { answer(JOINED()); });
  await m.settle();
  await act(async () => { place.current!.show(); });
  assert.ok(active() === addButton(m), 'once the code is there the button takes the keyboard again');
});

test('the button is not there while the list is being read', async (t) => {
  let answer!: (r: Response) => void;
  const m = await openLoops(t, () => new Promise<Response>((r) => { answer = r; }), true);
  assert.ok(m.view().includes('Looking for your machines…'), m.view());
  assert.equal(anyGo(m), undefined, m.view());
  await act(async () => { answer(json(200, listed([]))); });
  await m.settle();
  assert.ok(go(m, 'p1'), m.view());
});

test('the button is not there after a failed read', async (t) => {
  const m = await openLoops(t, () => json(500, { error: 'The server is busy.' }));
  assert.ok(m.view().includes('The machines could not be read.'), m.view());
  assert.equal(anyGo(m), undefined, m.view());
});

test('the button is not there with a machine to choose from', async (t) => {
  const m = await openLoops(t, () => listed([LAPTOP]));
  assert.ok(card(m, 'p1').textContent.includes('Runs on'), m.view());
  assert.equal(anyGo(m), undefined, m.view());
});

test('after a machine has joined, the card offers Runs on and the button is gone', async (t) => {
  let machines: typeof LAPTOP[] = [];
  const m = await openLoops(t, () => json(200, listed(machines)));
  assert.ok(go(m, 'p1'), m.view());
  machines = [LAPTOP];
  await act(async () => { markStale('machines'); });
  await m.settle();
  assert.ok(find(card(m, 'p1'), (n) => n.nodeName === 'LABEL' && n.textContent === 'Runs on'), m.view());
  assert.equal(anyGo(m), undefined, m.view());
});
