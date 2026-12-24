// A hint that was not taken (refused, server not reached, or another change still on its way) stays in its box with
// everything that was typed. Only an accepted one closes the form and empties it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const w = (tech: string, plain: string) => ({ tech, plain });
const none = w('none', 'None.');
const status = w('waiting to start', 'Waiting for its turn.');
const board: NowAnswer = {
  projects: 1, since: midnight(),
  cards: [
    { id: 'N-1', stage: 'ready', priority: 'high', title: 'Now playing', projectName: 'Notch', status },
    { id: 'N-2', stage: 'ready', priority: 'low', title: 'Keyboard cursor', projectName: 'Notch', status },
  ],
  red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};
const detail = (id: string, title: string): TaskDetail => ({
  id, stage: 'ready', priority: 'high', title, projectName: 'Notch', status, attempts: [],
  assignees: [{ value: 'auto', label: w('Automatic', 'Automatic (the lead decides)') }], assigned: 'auto',
  reason: w('not assigned yet', 'Nobody has this task yet.'),
});

const taken = (code: string, plain: string) => new Response(JSON.stringify({ changeId: 'c1', note: { code, ...w(code, plain) } }), { status: 200, headers: { 'x-change-id': 'c1' } });
const accepted = () => taken('hint_saved', 'Hint saved.');

/** An answer the test gives when it chooses to. */
function held() {
  let give!: (r: Response) => void;
  const answer = new Promise<Response>((r) => { give = r; });
  return { answer: () => answer, give };
}

type Answer = () => Response | Promise<Response>;

async function open(t: TestContext, o: { hint?: Answer; top?: Answer } = {}) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail('N-1', 'Now playing'));
  m.net.on('GET /api/tasks/N-2', () => detail('N-2', 'Keyboard cursor'));
  m.net.on('POST /api/tasks/N-1/hint', () => (o.hint ?? accepted)());
  if (o.top) m.net.on('POST /api/tasks/N-1/top', o.top);
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  await press(card(m, 'Now playing')); await m.settle();
  return m;
}
type M = Awaited<ReturnType<typeof open>>;
const card = (m: { box: Node_ }, title: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(title))!;
const button = (m: M, label: string) => byText(m.box, 'button', label);
const panel = (m: M) => (m.box.all() as Node_[]).find((n) => n.attributes.role === 'dialog')!;
const inPanel = (m: M, tag: string) => (panel(m).all() as Node_[]).find((n) => n.nodeName === tag);
const value = (m: M) => props(inPanel(m, 'INPUT')!).value as string;
const type = (m: M, v: string) => act(async () => { props(inPanel(m, 'INPUT')!).onChange({ target: { value: v }, currentTarget: { value: v } }); });
/** A short wait that does not ask for every answer to have arrived, unlike settle(), for while one is held back. */
const tick = () => act(async () => { await new Promise<void>((r) => setTimeout(r, 50)); });
const submit = async (m: M) => { await act(async () => { props(inPanel(m, 'FORM')!).onSubmit({ preventDefault() {} }); }); await tick(); };
const toggle = async (m: M) => { await press(button(m, 'Give a hint')); await tick(); };
const hints = (m: M) => m.net.sent.filter((s) => s.path === '/api/tasks/N-1/hint').map((s) => s.body);
// Looked for in the panel only: the Ask box behind it has a Send of its own.
const sendOff = (m: M, label = 'Send') => props(byText(panel(m), 'button', label)!).disabled as boolean;

async function write(m: M, text: string) { await toggle(m); await type(m, text); await submit(m); }

/** The form is open with the text, can be changed, and a second Send sends the same text again. */
async function keptAndSendsAgain(m: M, text: string) {
  assert.equal(value(m), text);
  assert.equal(props(inPanel(m, 'INPUT')!).readOnly, false);
  assert.equal(sendOff(m), false);
  await submit(m);
  assert.deepEqual(hints(m), [{ text }, { text }]);
  assert.equal(value(m), text);
}

test('a refused hint stays in its box, with the reason on the page', async (t) => {
  const m = await open(t, { hint: () => json(400, { error: 'That hint is too long. Keep it under 1000 characters. Nothing was changed.' }) });
  await write(m, 'look at the parser');
  assert.match(m.view(), /That hint is too long/);
  await keptAndSendsAgain(m, 'look at the parser');
});

test('a hint stays in its box when the server is not reached', async (t) => {
  const m = await open(t, { hint: () => Promise.reject(new TypeError('fetch failed')) });
  await write(m, 'look at the parser');
  assert.match(m.view(), /Can't reach VibMngr right now/);
  await keptAndSendsAgain(m, 'look at the parser');
});

test('while the answer is awaited the text cannot be changed or sent again', async (t) => {
  const h = held();
  const m = await open(t, { hint: h.answer });
  await write(m, 'look at the parser');
  assert.equal(props(inPanel(m, 'INPUT')!).readOnly, true);
  assert.equal(sendOff(m, 'Sending…'), true);
  await submit(m); await submit(m);
  assert.equal(hints(m).length, 1);
  // Closing and opening the form again does not offer a second send either.
  await toggle(m); await toggle(m);
  assert.equal(sendOff(m, 'Sending…'), true);
  await act(async () => h.give(accepted())); await m.settle();
  assert.equal(inPanel(m, 'FORM'), undefined);
});

test('an accepted hint closes the form, offers Undo and leaves an empty form', async (t) => {
  const m = await open(t);
  await write(m, 'look at the parser');
  assert.equal(inPanel(m, 'FORM'), undefined);
  assert.ok(button(m, 'Undo'));
  await toggle(m);
  assert.equal(value(m), '');
});

test('while another change is on its way Send says so and keeps the text', async (t) => {
  const h = held();
  const m = await open(t, { top: h.answer });
  await press(button(m, 'Move to top')); await tick();
  await write(m, 'look at the parser');
  assert.deepEqual(hints(m), []);
  assert.match(m.view(), /Another change is still on its way\. Press Send again in a moment\./);
  assert.equal(value(m), 'look at the parser');
  assert.equal(sendOff(m), false);
  await act(async () => h.give(taken('task_top', 'Moved to the top.'))); await m.settle();
  await submit(m);
  assert.deepEqual(hints(m), [{ text: 'look at the parser' }]);
  assert.equal(inPanel(m, 'FORM'), undefined);
});

test('closing the form keeps the text, and another task has an empty one', async (t) => {
  const m = await open(t);
  await toggle(m); await type(m, 'half a thought');
  await toggle(m);
  assert.equal(inPanel(m, 'FORM'), undefined);
  await toggle(m);
  assert.equal(value(m), 'half a thought');
  await press(card(m, 'Keyboard cursor')); await m.settle();
  await toggle(m);
  assert.equal(value(m), '');
});
