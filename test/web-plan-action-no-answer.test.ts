// A button on Plan that gets no answer ends with a plain reason, and the lists are read again, instead of blocking the
// buttons without a word.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { Plan, PlanItem, PlanItems, QueueTask } from '../shared/plan.ts';

const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');
const { clearResources, refreshAll } = await import('../web/src/lib/resource.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';

const goal = (id: string, title: string) => ({ id, title, project: 'Notch', progress: { tech: 'none', plain: 'Not started' }, merged: 0, total: 0 });
const task = (id: string, title: string): QueueTask => ({ id, title, project: 'Notch', priority: 'medium', why: null });
const PLAN: Plan = {
  goals: [goal('g1', 'Live board'), goal('g2', 'Run records')],
  ideas: [{ id: 'i1', text: 'Team presets', project: 'Notch', projectId: 'p1', state: 'new', status: null }],
  projects: [{ id: 'p1', name: 'Notch' }],
  closed: [{ id: 'g3', title: 'Old goal', project: 'Notch', state: 'done' }],
};
const EMPTY: Plan = { goals: [], ideas: [], projects: [{ id: 'p1', name: 'Notch' }] };
const item = (id: string, text: string, state: PlanItem['state'] = 'open'): PlanItem =>
  ({ id, projectId: 'p1', kind: 'part', text, askedBy: 'owner', slice: 1, state, dropSuggested: null, createdAt: 1 });
const ITEMS: PlanItems = { items: [item('a', 'Sign in'), item('b', 'Sign out')], dropped: [item('c', 'Reports', 'dropped')] };

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** Plan on a clock the test moves. Each held answer waits until the test gives it. */
async function open(t: TestContext, o: { plan?: () => Plan; queue?: QueueTask[]; items?: PlanItems } = {}) {
  clearResources();
  connection.report(true);
  const router = createMemoryRouter([{ path: '*', element: createElement(PlanScreen) }], { initialEntries: ['/plan'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on('GET /api/plan', o.plan ?? (() => PLAN));
  m.net.on('GET /api/queue', () => ({ tasks: o.queue ?? [task('N-1', 'Now playing'), task('N-2', 'Sync notes')] }));
  m.net.on('GET /api/projects/p1/plan-items', () => o.items ?? { items: [], dropped: [] });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => refreshAll()); // the first read ran before the answers above were in place
  await m.settle();

  const answers: ((r: Response) => void)[] = [];
  const hold = (key: string) => m.net.on(key, () => new Promise<Response>((r) => { answers.push(r); }));
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  const tap = async (n: Node_ | undefined) => { await press(n); await flush(); };
  const respond = async (status: number, body: unknown) => {
    await act(async () => { answers.at(-1)!(new Response(JSON.stringify(body), { status })); });
    await flush();
    await tick(100);
  };
  const root = m.box as Node_;
  const button = (words: string) => byText(root, 'button', words);
  const labelled = (label: string) => find(root, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] === label);
  const input = (label: string) => {
    const l = find(root, (n) => n.nodeName === 'LABEL' && n.textContent === label);
    return l && find(root, (n) => n.nodeName === 'INPUT' && n.attributes.id === (l.attributes.for ?? props(l).htmlFor));
  };
  const type = async (label: string, value: string) => { await act(async () => { props(input(label)!).onChange({ target: { value } }); }); };
  /** Sends the form that holds the input of this label. */
  const submit = async (label: string) => {
    const form = find(root, (n) => n.nodeName === 'FORM' && n.textContent.includes(label))!;
    await act(async () => { props(form).onSubmit({ preventDefault() {}, currentTarget: form }); });
    await flush();
  };
  const sent = (method: string, path: string) => m.net.sent.filter((s) => s.method === method && s.path === path).length;
  const advanced = async () => { await act(async () => setMe({ ...m.net.me, mode: 'advanced' })); await flush(); };
  return { m, hold, freeze, tick, tap, respond, button, labelled, input, type, submit, sent, advanced };
}
type Screen = Awaited<ReturnType<typeof open>>;

/** Sends, waits the whole limit, sees the sentence and the list read again, and sees a second press send again. */
async function givesUp(a: Screen, method: string, path: string, act_: () => Promise<void>, read = '/api/plan') {
  a.hold(`${method} ${path}`);
  a.freeze();
  await act_();
  assert.equal(a.sent(method, path), 1);
  const reads = a.sent('GET', read);
  await a.tick(SEND_LIMIT_MS - 1);
  await act_();
  assert.equal(a.sent(method, path), 1, 'still waiting, so the second press does nothing');
  assert.ok(!a.m.view().includes(PLAIN));
  await a.tick(1);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes(TECH));
  assert.ok(a.sent('GET', read) > reads, 'read again');
  await act_();
  assert.equal(a.sent(method, path), 2, 'the buttons work again');
}

test('moving a goal without an answer ends with the plain sentence in Simple and the technical one in Advanced', async (t) => {
  const a = await open(t);
  await givesUp(a, 'POST', '/api/goals/g1/move', () => a.tap(a.labelled('Move down: Live board')));
  await a.advanced();
  assert.ok(a.m.view().includes(TECH));
  assert.ok(!a.m.view().includes(PLAIN));
});

for (const [name, method, path, label] of [
  ['marking a goal done', 'PATCH', '/api/goals/g1', 'Mark done: Live board'],
  ['dropping a goal', 'PATCH', '/api/goals/g1', 'Drop: Live board'],
  ["'Top' on a task", 'POST', '/api/tasks/N-2/top', 'Top: Sync notes'],
  ['shaping an idea', 'POST', '/api/ideas/i1/shape', 'Shape it: Team presets'],
  ['dropping an idea', 'POST', '/api/ideas/i1/drop', 'Drop: Team presets'],
] as const) {
  test(`${name} without an answer ends with the sentence and can be done again`, async (t) => {
    const a = await open(t);
    await givesUp(a, method, path, () => a.tap(a.labelled(label)));
  });
}

test('opening a closed goal again without an answer ends with the sentence and can be done again', async (t) => {
  const a = await open(t);
  await a.tap(a.button('Show 1 closed goal'));
  await givesUp(a, 'PATCH', '/api/goals/g3', () => a.tap(a.labelled('Open again: Old goal')));
});

test("'Add a goal' without an answer keeps the typed text and can be sent again", async (t) => {
  const a = await open(t);
  const label = 'What should the loops work towards?';
  await a.type(label, 'Offline use');
  await givesUp(a, 'POST', '/api/goals', () => a.submit(label));
  assert.equal(props(a.input(label)!).value, 'Offline use');
});

test('the typed goal stays when the unanswered one turns the empty Plan into the lists', async (t) => {
  let now = EMPTY;
  const a = await open(t, { plan: () => now, queue: [] });
  const label = 'What should the loops work towards?';
  await a.type(label, 'Offline use');
  a.hold('POST /api/goals');
  a.freeze();
  await a.submit(label);
  now = { ...EMPTY, goals: [goal('g9', 'Offline use')] };
  await a.tick(SEND_LIMIT_MS);
  assert.ok(a.m.view().includes('Goals, in order'));
  assert.equal(props(a.input(label)!).value, 'Offline use');
});

test('renaming a goal without an answer keeps the typed text and can be sent again', async (t) => {
  const a = await open(t);
  await a.tap(a.labelled('Rename: Live board'));
  await a.type('New name', 'Board on the wall');
  await givesUp(a, 'PATCH', '/api/goals/g1', () => a.submit('New name'));
  assert.equal(props(a.input('New name')!).value, 'Board on the wall');
});

for (const [name, path, label] of [
  ['Move', '/api/plan-items/a/move', 'Move down: Sign in'],
  ['Drop', '/api/plan-items/a/drop', 'Drop: Sign in'],
  ['Open again', '/api/plan-items/c/open', 'Open again: Reports'],
] as const) {
  test(`${name} on an item without an answer ends with the sentence and can be done again`, async (t) => {
    const a = await open(t, { items: ITEMS });
    await a.tap(a.button('Dropped (1)'));
    await givesUp(a, 'POST', path, () => a.tap(a.labelled(label)), '/api/projects/p1/plan-items');
  });
}

test("'Change' of an item without an answer stays open with its text and can be sent again", async (t) => {
  const a = await open(t, { items: ITEMS });
  await a.tap(a.labelled('Change: Sign in'));
  await a.type('What it should say', 'Sign in by mail');
  await givesUp(a, 'PATCH', '/api/plan-items/a', () => a.submit('What it should say'), '/api/projects/p1/plan-items');
  assert.equal(props(a.input('What it should say')!).value, 'Sign in by mail');
});

test('an answer just before the limit counts, with its Undo', async (t) => {
  const a = await open(t);
  a.hold('POST /api/goals/g1/move');
  a.freeze();
  await a.tap(a.labelled('Move down: Live board'));
  await a.tick(SEND_LIMIT_MS - 1);
  await a.respond(200, { changeId: 'c1', note: { code: 'x', tech: 'goal moved (tech)', plain: 'Goal moved down.' } });
  assert.ok(a.m.view().includes('Goal moved down.'));
  assert.ok(a.button('Undo'));
  assert.ok(!a.m.view().includes(PLAIN));
});

for (const [name, method, path, label, items] of [
  ['a goal', 'POST', '/api/goals/g1/move', 'Move down: Live board', undefined],
  ['an item', 'POST', '/api/plan-items/a/drop', 'Drop: Sign in', ITEMS],
] as const) {
  test(`a refused change of ${name} says its own reason and causes no extra read`, async (t) => {
    const a = await open(t, { items });
    a.hold(`${method} ${path}`);
    a.freeze();
    await a.tap(a.labelled(label));
    const reads = a.m.net.sent.filter((s) => s.method === 'GET').length;
    await a.respond(409, { error: 'That is no longer there.', code: 'x', tech: 'gone (tech)' });
    assert.ok(a.m.view().includes('That is no longer there.'));
    assert.ok(!a.m.view().includes(PLAIN));
    assert.equal(a.m.net.sent.filter((s) => s.method === 'GET').length, reads);
  });
}
