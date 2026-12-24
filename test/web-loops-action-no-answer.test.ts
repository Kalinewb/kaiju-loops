// A loop button that gets no answer ends with a plain reason and reads the lists again, and so does an unanswered Undo.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { loop, button, type } from './helpers/web-loop.ts';
import type { LoopEntry, ProjectLoopEntry } from '../shared/loops.ts';

const { LoopsScreen } = await import('../web/src/screens/loops/LoopsScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';
const why = { code: 'loop_stopped_ready', tech: 'stopped · setup complete', plain: 'Stopped: ready to start.' };

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** Runs the mounted page on a clock that stands still. Each held answer waits until the test gives it. */
function clock(t: TestContext, m: Mounted) {
  connection.report(true);
  const answers: ((r: Response) => void)[] = [];
  const hold = (key: string) => m.net.on(key, () => new Promise<Response>((r) => { answers.push(r); }));
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  /** A press as the browser would pass it on: a disabled button gets none. */
  const tap = async (n: Node_ | undefined) => { assert.ok(n, 'the button is there'); if (!props(n).disabled) await press(n); await flush(); };
  /** Gives the newest held answer, then lets the lists be told to read again. */
  const respond = async (body: unknown, headers: Record<string, string> = {}) => {
    await act(async () => { answers.at(-1)!(new Response(JSON.stringify(body), { status: 200, headers })); });
    await flush();
    await tick(100);
  };
  const count = (method: string, path: string) => m.net.sent.filter((s) => s.method === method && s.path === path).length;
  const bodies = (method: string, path: string) => m.net.sent.filter((s) => s.method === method && s.path === path).map((s) => s.body);
  const advanced = async () => { await act(async () => setMe({ ...m.net.me, mode: 'advanced' })); await flush(); };
  return { m, hold, freeze, tick, tap, respond, count, bodies, advanced };
}
type Clock = ReturnType<typeof clock>;

/** Presses, waits the whole limit, sees the sentence, sees the list read again, and sees a second press send again. */
async function givesUp(a: Clock, method: string, path: string, read: string, act_: () => Promise<void>) {
  await act_();
  assert.equal(a.count(method, path), 1);
  const reads = a.count('GET', read);
  await a.tick(SEND_LIMIT_MS - 1);
  await act_();
  assert.equal(a.count(method, path), 1, 'still waiting, so the second press does nothing');
  assert.ok(!a.m.view().includes(PLAIN));
  await a.tick(1);
  await a.tick(100);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes(TECH));
  assert.ok(a.count('GET', read) > reads, 'read again');
  await act_();
  assert.equal(a.count(method, path), 2, 'the buttons work again');
}

// ---------- Loops ----------

const card = (o: Partial<LoopEntry> = {}): LoopEntry => ({
  project_id: 'p1', name: 'Notch', stage: 'development', setup_state: 'ready', state: 'setting_up', engineers_max: 2, machine: 'Laptop', reason: why, ...o,
});

async function loopsPage(t: TestContext, entry: LoopEntry) {
  const router = createMemoryRouter([{ path: '/loops', element: createElement(LoopsScreen) }, { path: '*', element: null }], { initialEntries: ['/elsewhere'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  setMe(m.net.me);
  m.net.on('GET /api/loops', () => ({ loops: [entry] }));
  m.net.on('GET /api/projects', () => ({ projects: [], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } }));
  await act(async () => { await router.navigate('/loops'); });
  await m.settle();
  return clock(t, m);
}
const select = (a: Clock) => find(a.m.box, (n) => n.nodeName === 'SELECT')!;
const chooseMachine = async (a: Clock) => {
  if (!props(select(a)).disabled) await act(async () => { props(select(a)).onChange({ target: { value: 'm1' } }); });
  await flush();
};

test('Stop without an answer ends with the plain sentence in Simple and the technical one in Advanced', async (t) => {
  const a = await loopsPage(t, card({ state: 'running' }));
  a.hold('POST /api/loops/p1/stop');
  a.freeze();
  await givesUp(a, 'POST', '/api/loops/p1/stop', '/api/loops', () => a.tap(button(a.m as never, 'Stop')));
  await a.advanced();
  assert.ok(a.m.view().includes(TECH));
  assert.ok(!a.m.view().includes(PLAIN));
});

test('Start without an answer ends with the sentence and can be pressed again', async (t) => {
  const a = await loopsPage(t, card());
  a.hold('POST /api/loops/p1/start');
  a.freeze();
  await givesUp(a, 'POST', '/api/loops/p1/start', '/api/loops', () => a.tap(button(a.m as never, 'Start')));
});

test('"Runs on" without an answer ends with the sentence and can be chosen again', async (t) => {
  const a = await loopsPage(t, card({ machine: null }));
  a.hold('PATCH /api/projects/p1');
  a.freeze();
  await givesUp(a, 'PATCH', '/api/projects/p1', '/api/loops', () => chooseMachine(a));
});

const stopped = card({ state: 'stopped' });

async function stoppedWithUndo(t: TestContext) {
  const a = await loopsPage(t, card({ state: 'running' }));
  a.hold('POST /api/loops/p1/stop');
  a.freeze();
  await a.tap(button(a.m as never, 'Stop'));
  await a.respond(stopped, { 'x-change-id': 'c1' });
  return a;
}

test('an Undo without an answer reads the list again, says the sentence alone and offers "Try again"', async (t) => {
  const a = await stoppedWithUndo(t);
  a.hold('POST /api/undo/c1');
  await a.tap(button(a.m as never, 'Undo'));
  const reads = a.count('GET', '/api/loops');
  await a.tick(SEND_LIMIT_MS);
  await a.tick(100);
  assert.ok(a.count('GET', '/api/loops') > reads, 'read again');
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes('Could not undo.'));
  // The sections below the cards have their own 'Try again'; the one in the message is drawn last.
  await a.tap((a.m.box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent.trim() === 'Try again').at(-1));
  assert.equal(a.count('POST', '/api/undo/c1'), 2);
});

test('a refused Undo says "Could not undo." and reads nothing again', async (t) => {
  const a = await stoppedWithUndo(t);
  a.m.net.on('POST /api/undo/c1', () => json(409, { error: 'It has changed since.' }));
  const reads = a.count('GET', '/api/loops');
  await a.tap(button(a.m as never, 'Undo'));
  await a.tick(100);
  assert.ok(a.m.view().includes('Could not undo. It has changed since.'));
  assert.equal(a.count('GET', '/api/loops'), reads);
});

test('an answer just before the limit counts', async (t) => {
  const a = await loopsPage(t, card({ state: 'running' }));
  a.hold('POST /api/loops/p1/stop');
  a.freeze();
  await a.tap(button(a.m as never, 'Stop'));
  await a.tick(SEND_LIMIT_MS - 1);
  await a.respond(stopped, { 'x-change-id': 'c1' });
  await a.tick(1);
  assert.ok(a.m.view().includes('Notch is stopped.'));
  assert.ok(button(a.m as never, 'Undo'));
  assert.ok(!a.m.view().includes(PLAIN));
});

// ---------- a project's page ----------

const URL = '/api/projects/p1/loops';
const added = (o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id: 'l1', project_id: 'p1', name: 'Look around', job: 'check', wakes: 'on_ask', wakes_arg: null, state: 'running',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [{ id: 'q', name: 'qa', template: 'qa-tester', count: 1, working: true }],
  asked: false, reason: why, ...o,
});
const BUILD = added({ id: 'p1', name: 'Build', job: 'build', wakes: 'always', state: 'stopped' });

async function projectPage(t: TestContext, list: ProjectLoopEntry[]) {
  const m = await loop(t, []);
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on(`GET ${URL}`, () => ({ loops: list }));
  await act(async () => markStale());
  await m.settle();
  return clock(t, m);
}

for (const [label, state, method, path] of [
  ['Pause', 'running', 'POST', '/api/project-loops/l1/stop'],
  ['Start', 'stopped', 'POST', '/api/project-loops/l1/start'],
  ['Ask now', 'running', 'POST', '/api/project-loops/l1/ask'],
  ['Remove', 'stopped', 'DELETE', '/api/project-loops/l1'],
] as const) {
  test(`${label} on a project's page without an answer ends with the sentence and can be pressed again`, async (t) => {
    const a = await projectPage(t, [BUILD, added({ state })]);
    a.hold(`${method} ${path}`);
    a.freeze();
    await givesUp(a, method, path, URL, () => a.tap(button(a.m as never, `${label}: Look around`)));
  });
}

const form = (a: Clock, name: string) => find(a.m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const radio = (a: Clock, name: string, value: string) => find(form(a, name), (n) => n.nodeName === 'INPUT' && props(n).value === value)!;

test('"Add a loop" without an answer stays open with what was chosen, and can be sent again', async (t) => {
  const a = await projectPage(t, [BUILD]);
  await press(button(a.m as never, 'Add a loop'));
  await choose(radio(a, 'Add a loop', 'check'));
  await press(button(a.m as never, 'Next'));
  await choose(radio(a, 'Add a loop', 'on_ask'));
  await press(button(a.m as never, 'Next'));
  await press(button(a.m as never, 'Next'));
  a.hold(`POST ${URL}`);
  a.freeze();
  await givesUp(a, 'POST', URL, URL, () => a.tap(button(a.m as never, 'Add')));
  const [first, second] = a.bodies('POST', URL);
  assert.equal((first as { wakes: string }).wakes, 'on_ask');
  assert.deepEqual(second, first);
  assert.ok(form(a, 'Add a loop'));
});

test('"Change" without an answer stays open with what was typed, and can be sent again', async (t) => {
  const a = await projectPage(t, [BUILD, added()]);
  await press(button(a.m as never, 'Change: Look around'));
  const name = () => find(form(a, 'Change Look around'), (n) => n.nodeName === 'INPUT' && props(n).type === 'text')!;
  await type(name(), 'Watch the app');
  a.hold('PATCH /api/project-loops/l1');
  a.freeze();
  await givesUp(a, 'PATCH', '/api/project-loops/l1', URL, () => a.tap(button(a.m as never, 'Save')));
  assert.equal(props(name()).value, 'Watch the app');
  const [first, second] = a.bodies('PATCH', '/api/project-loops/l1');
  assert.deepEqual(first, { name: 'Watch the app' });
  assert.deepEqual(second, first);
});
