// What was typed in the Ask box on Now, and an idea's words waiting under it, are still there after another screen or a
// page load. A send that is on its way goes on, and is not sent twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props, store } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { screenSettler } from './helpers/settle.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { IdeaPanel } = await import('../web/src/app/IdeaPanel.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { forgetSends } = await import('../web/src/lib/drafts.ts');

const KEY = 'vibmngr-draft-ask';
const IDEA_KEY = 'vibmngr-draft-idea';
const midnight = () => new Date().setHours(0, 0, 0, 0);
const board: NowAnswer = {
  projects: 1, since: 0, cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 2, idle: { tech: 'none', plain: 'None.' }, tests: { count: 0, cause: { tech: '-', plain: '-' } }, slot: { count: 0, cause: { tech: '-', plain: '-' } }, mergedToday: 0 },
};
type Shown = 'now' | 'idea' | 'other';

/** The page as the app holds it: Now, the Idea panel or another screen, with the messages on every one of them. */
async function app(t: TestContext, saved: Record<string, string> = {}) {
  forgetSends(); // a page that has just been loaded
  let show: (s: Shown) => void = () => {};
  function Later() {
    const [shown, set] = useState<Shown>('other'); show = set;
    return createElement(Fragment, null,
      shown === 'now' ? createElement(NowScreen) : shown === 'idea' ? createElement(IdeaPanel, { onClose: () => set('other') }) : null,
      createElement(ToastHost));
  }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }), { saved });
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('GET /api/feedback/choices', () => ({ projects: [], tasks: [], last: null }));
  m.net.on('POST /api/undo/cA', () => ({ ok: true, changeId: 'c-undo' }));
  const answers: ((r: Response) => void)[] = [];
  m.net.on('POST /api/ideas', () => new Promise<Response>((r) => { answers.push(r); }));
  const settle = screenSettler(m.box, { quietMs: 40, held: () => answers.length }); // the held sends are not waited for
  const open = async (s: Shown) => { await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(s); }); await settle(); };
  const input = () => find(m.box, (n) => n.nodeName === 'INPUT') as Node_;
  const value = () => props(input()).value as string;
  const change = async (node: Node_, v: string) => { await act(async () => { props(node).onChange({ target: { value: v }, currentTarget: node }); }); };
  const type = (v: string) => change(input(), v);
  const enter = async () => { await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM')!).onSubmit({ preventDefault() {} }); }); await settle(); };
  const answer = async (status = 201) => {
    await act(async () => {
      answers.shift()!(status < 300
        ? new Response(JSON.stringify({ id: 'i' }), { status, headers: { 'x-change-id': 'cA' } })
        : json(status, { error: 'The team is resting.' }));
    });
    await settle();
  };
  const button = (label: string) => byText(m.box, 'button', label);
  const undo = async () => { await press(button('Undo')); await settle(); };
  const posts = () => m.net.sent.filter((s) => s.method === 'POST' && s.path === '/api/ideas').length;
  await open('now');
  return { ...m, open, input, value, change, type, enter, answer, button, undo, posts };
}

/** What the browser still holds, for a page loaded again. */
const kept = () => Object.fromEntries(store);

test('typed text is there after another screen and after a page load, a question too', async (t) => {
  const a = await app(t);
  await a.type('Add dark mode');
  await a.open('other');
  assert.ok(!a.input());
  await a.open('now');
  assert.equal(a.value(), 'Add dark mode');
  await a.type('why is it waiting?');
  const loaded = await app(t, kept());
  assert.equal(loaded.value(), 'why is it waiting?');
  assert.equal(loaded.posts(), 0);
});

test('the words of an idea taken back still wait under the input, and "Put it back" works', async (t) => {
  const a = await app(t);
  await a.type('Add dark mode'); await a.enter(); await a.answer();
  await a.type('Faster search');
  await a.undo();
  await a.open('other');
  await a.open('now');
  assert.match(a.view(), /Your idea: Add dark mode/);
  const loaded = await app(t, kept());
  assert.equal(loaded.value(), 'Faster search');
  assert.match(loaded.view(), /Your idea: Add dark mode/);
  await press(loaded.button('Put it back'));
  assert.equal(loaded.value(), 'Faster search Add dark mode');
  assert.doesNotMatch(loaded.view(), /Your idea:/);
  assert.deepEqual(JSON.parse(store.get(KEY)!), { text: 'Faster search Add dark mode', back: '' });
});

test('an accepted idea leaves nothing in the storage, also when the owner left before the answer', async (t) => {
  const a = await app(t);
  await a.type('Add dark mode'); await a.enter(); await a.answer();
  assert.equal(store.get(KEY), undefined);
  await a.type('Faster search'); await a.enter();
  await a.open('other');
  assert.ok(store.get(KEY));
  await a.answer();
  assert.equal(store.get(KEY), undefined);
  await a.open('now');
  assert.equal(a.value(), '');
});

test('an idea on its way is shown on coming back, cannot be sent twice, and leaves an empty input', async (t) => {
  const a = await app(t);
  await a.type('Add dark mode'); await a.enter();
  await a.open('other');
  await a.open('now');
  assert.equal(a.value(), 'Add dark mode');
  assert.equal(props(a.input()).readOnly, true);
  assert.match(a.view(), /Sending…/);
  await a.enter();
  assert.equal(a.posts(), 1);
  await a.answer();
  assert.equal(a.value(), '');
  assert.equal(props(a.input()).readOnly, false);
  assert.doesNotMatch(a.view(), /Sending…/);
});

test('Undo on another screen brings the words back into an empty box', async (t) => {
  const a = await app(t);
  await a.type('Add dark mode'); await a.enter(); await a.answer();
  await a.open('other');
  await a.undo();
  await a.open('now');
  assert.equal(a.value(), 'Add dark mode');
  assert.doesNotMatch(a.view(), /Your idea:/);
});

test('Undo on another screen keeps both the words typed since and the idea', async (t) => {
  const a = await app(t);
  await a.type('Add dark mode'); await a.enter(); await a.answer();
  await a.type('Faster search');
  await a.open('other');
  await a.undo();
  await a.open('now');
  assert.equal(a.value(), 'Faster search');
  assert.match(a.view(), /Your idea: Add dark mode/);
});

test('a refused idea is still there after leaving and coming back, with why, until Send is pressed again', async (t) => {
  const a = await app(t);
  await a.type('Add dark mode'); await a.enter();
  await a.open('other');
  await a.answer(409);
  await a.open('now');
  assert.equal(a.value(), 'Add dark mode');
  assert.equal(props(a.input()).readOnly, false);
  assert.match(a.view(), /The team is resting\./);
  await a.type('why is it waiting?'); await a.enter();
  assert.doesNotMatch(a.view(), /The team is resting\./);
});

test('damaged storage leaves the box empty and working', async (t) => {
  for (const damaged of ['{not json', '7', '{"text":5,"back":["x"]}']) {
    const a = await app(t, { [KEY]: damaged });
    assert.equal(a.value(), '', damaged);
    assert.doesNotMatch(a.view(), /Your idea:/, damaged);
    await a.type('Add dark mode');
    assert.equal(a.value(), 'Add dark mode', damaged);
  }
});

test('with a storage that throws the box works while it is open', async (t) => {
  const a = await app(t);
  await a.open('other');
  const real = globalThis.localStorage;
  const blocked = () => { throw new Error('blocked'); };
  Object.assign(globalThis, { localStorage: { getItem: blocked, setItem: blocked, removeItem: blocked } });
  t.after(() => { Object.assign(globalThis, { localStorage: real }); });
  await a.open('now');
  await a.type('Add dark mode'); await a.enter(); await a.answer();
  assert.equal(a.value(), '');
  await a.type('Faster search');
  await a.undo();
  assert.equal(a.value(), 'Faster search');
  await press(a.button('Put it back'));
  assert.equal(a.value(), 'Faster search Add dark mode');
});

test('the Ask box and the Idea panel keep their words apart', async (t) => {
  const a = await app(t, { [IDEA_KEY]: JSON.stringify({ text: 'From the panel', project: null }) });
  const area = () => find(a.box, (n) => n.nodeName === 'TEXTAREA') as Node_;
  assert.equal(a.value(), '');
  await a.type('From the Ask box');
  await a.open('idea');
  assert.equal(props(area()).value, 'From the panel');
  await a.change(area(), 'Changed in the panel');
  await a.open('now');
  assert.equal(a.value(), 'From the Ask box');
  await a.enter(); await a.answer();
  await a.open('idea');
  assert.equal(props(area()).value, 'Changed in the panel');
});
