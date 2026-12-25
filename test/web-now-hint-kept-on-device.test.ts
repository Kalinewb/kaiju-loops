// A half-written hint is still there after the task's panel is closed, another screen or a page load, until the server
// has taken it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, Fragment } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const KEY = 'vibmngr-draft-hints';
const ANSWERS = 'vibmngr-draft-answers';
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
const accepted = () => new Response(JSON.stringify({ changeId: 'c1', note: { code: 'hint_saved', ...w('hint_saved', 'Hint saved.') } }), { status: 200, headers: { 'x-change-id': 'c1' } });

/** An answer the test gives when it chooses to. */
function held() {
  let give!: (r: Response) => void;
  const answer = new Promise<Response>((r) => { give = r; });
  return { answer: () => answer, give };
}

async function open(t: TestContext, o: { hint?: () => Response | Promise<Response>; saved?: Record<string, string> } = {}) {
  const router = createMemoryRouter([
    { path: '/now', element: createElement(NowScreen) },
    { path: '/other', element: createElement('p', null, 'Another screen') },
  ], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(Fragment, null, createElement(RouterProvider, { router }), createElement(ToastHost)), { saved: o.saved });
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/tasks/N-1', () => detail('N-1', 'Now playing'));
  m.net.on('GET /api/tasks/N-2', () => detail('N-2', 'Keyboard cursor'));
  m.net.on('POST /api/tasks/N-1/hint', () => (o.hint ?? accepted)());
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  await m.settle();
  await act(async () => { const { refreshAll } = await import('../web/src/lib/resource.ts'); refreshAll(); });
  await m.settle();
  const go = async (path: string) => { await act(async () => { await router.navigate(path); }); await m.settle(); };
  return { ...m, go };
}
type M = Awaited<ReturnType<typeof open>>;
const card = (m: M, title: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(title))!;
const all = (node: Node_) => node.all() as Node_[];
const panel = (m: M) => all(m.box).find((n) => n.attributes.role === 'dialog')!;
const inPanel = (m: M, tag: string) => all(panel(m)).find((n) => n.nodeName === tag);
const value = (m: M) => props(inPanel(m, 'INPUT')!).value as string;
const type = (m: M, v: string) => act(async () => { props(inPanel(m, 'INPUT')!).onChange({ target: { value: v } }); });
/** A short wait that does not ask for every answer to have arrived, unlike settle(), for while one is held back. */
const tick = () => act(async () => { await new Promise<void>((r) => setTimeout(r, 50)); });
const submit = async (m: M) => { await act(async () => { props(inPanel(m, 'FORM')!).onSubmit({ preventDefault() {} }); }); await tick(); };
const show = async (m: M, title = 'Now playing') => { await press(card(m, title)); await m.settle(); };
const close = async (m: M) => { await press(byText(panel(m), 'button', 'Close')); await tick(); };
const toggle = async (m: M) => { await press(byText(panel(m), 'button', 'Give a hint')); await tick(); };
const write = async (m: M, text: string) => { await show(m); await toggle(m); await type(m, text); };
const kept = () => JSON.parse(store.get(KEY) ?? 'null') as [string, string][] | null;

/** The form is open with the text, and the keyboard is not in its box. */
function shows(m: M, text: string) {
  assert.ok(inPanel(m, 'FORM'), 'the form is open');
  assert.equal(value(m), text);
  assert.notEqual((document as unknown as { activeElement: unknown }).activeElement, inPanel(m, 'INPUT'));
}

test('the text is there after the panel is closed and opened again, and the keyboard is not moved into it', async (t) => {
  const m = await open(t);
  await write(m, 'look at the parser');
  await close(m);
  await show(m);
  shows(m, 'look at the parser');
});

test('the text is there after leaving Now and coming back', async (t) => {
  const m = await open(t);
  await write(m, 'look at the parser');
  await m.go('/other');
  await m.go('/now');
  await show(m);
  shows(m, 'look at the parser');
});

test('the text is there with the storage as a new page load finds it', async (t) => {
  let saved = '';
  await t.test('first page', async (s) => {
    await write(await open(s), 'look at the parser');
    saved = store.get(KEY)!;
  });
  const m = await open(t, { saved: { [KEY]: saved } });
  await show(m);
  shows(m, 'look at the parser');
});

test('another task has a closed form and an empty box, and its hint loses nothing of the first', async (t) => {
  const m = await open(t);
  await write(m, 'look at the parser');
  await close(m);
  await show(m, 'Keyboard cursor');
  assert.equal(inPanel(m, 'FORM'), undefined);
  await toggle(m);
  assert.equal(value(m), '');
  await type(m, 'arrow keys');
  assert.deepEqual(kept(), [['N-1', 'look at the parser'], ['N-2', 'arrow keys']]);
});

test('an accepted hint is no longer kept', async (t) => {
  const m = await open(t);
  await write(m, '  look at the parser  ');
  await submit(m); await m.settle();
  assert.equal(store.has(KEY), false);
});

test('the same when the panel was closed before the answer', async (t) => {
  const h = held();
  const m = await open(t, { hint: h.answer });
  await write(m, 'look at the parser');
  await submit(m);
  await close(m);
  assert.deepEqual(kept(), [['N-1', 'look at the parser']]);
  await act(async () => h.give(accepted())); await m.settle();
  assert.equal(store.has(KEY), false);
  await show(m);
  assert.equal(inPanel(m, 'FORM'), undefined);
});

test('text typed after the panel was opened again stays when the first hint is accepted', async (t) => {
  const h = held();
  const m = await open(t, { hint: h.answer });
  await write(m, 'look at the parser');
  await submit(m);
  await close(m);
  await press(card(m, 'Now playing')); await tick();
  await type(m, 'and at the lexer');
  await act(async () => h.give(accepted())); await m.settle();
  assert.deepEqual(kept(), [['N-1', 'and at the lexer']]);
  assert.equal(value(m), 'and at the lexer');
});

test('a refused hint is still there after closing and opening', async (t) => {
  const m = await open(t, { hint: () => json(400, { error: 'That hint is too long.' }) });
  await write(m, 'look at the parser');
  await submit(m); await m.settle();
  await close(m);
  await show(m);
  shows(m, 'look at the parser');
});

/** The panel opens with a closed, empty form, and typing and sending work. */
async function works(m: M) {
  await show(m);
  assert.equal(inPanel(m, 'FORM'), undefined);
  await toggle(m);
  assert.equal(value(m), '');
  await type(m, 'look at the parser');
  assert.equal(value(m), 'look at the parser');
  await submit(m); await m.settle();
  assert.deepEqual(m.net.sent.filter((s) => s.method === 'POST').map((s) => s.body), [{ text: 'look at the parser' }]);
  assert.equal(inPanel(m, 'FORM'), undefined);
}

for (const stored of ['{', '5', '[["N-1",5]]']) {
  test(`damaged storage (${stored}) leaves the box working`, async (t) => {
    await works(await open(t, { saved: { [KEY]: stored } }));
  });
}

test('storage that throws leaves the box working', async (t) => {
  const real = globalThis.localStorage;
  const refuse = () => { throw new Error('refused'); };
  Object.assign(globalThis, { localStorage: { ...real, getItem: refuse, setItem: refuse, removeItem: refuse } });
  t.after(() => { Object.assign(globalThis, { localStorage: real }); });
  await works(await open(t));
});

test('of 21 kept hints the oldest goes, and the "Needs you" texts are not touched', async (t) => {
  const older: [string, string][] = Array.from({ length: 19 }, (_, i) => [`T-${i}`, 'old']);
  const answers = JSON.stringify([['q', 'Blue']]);
  const m = await open(t, { saved: { [KEY]: JSON.stringify([['oldest', 'first'], ...older]), [ANSWERS]: answers } });
  await write(m, 'twenty-first');
  assert.deepEqual(kept()!.map(([id]) => id), [...older.map(([id]) => id), 'N-1']);
  assert.equal(store.get(ANSWERS), answers);
});
