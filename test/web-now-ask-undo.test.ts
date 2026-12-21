// Undo of a sent idea in the Ask box never loses words: other typed words stay in the input and the idea's words wait
// on a line with "Put it back"; an empty input just gets the idea's words back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { NowAnswer } from '../shared/now.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const board: NowAnswer = {
  projects: 1, since: 0, cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 2, idle: { tech: 'none', plain: 'None.' }, tests: { count: 0, cause: { tech: '-', plain: '-' } }, slot: { count: 0, cause: { tech: '-', plain: '-' } }, mergedToday: 0 },
};
const recorded = (body: unknown, changeId: string) => new Response(JSON.stringify(body), { status: 201, headers: { 'x-change-id': changeId } });

async function now(t: TestContext) {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(Fragment, null, createElement(NowScreen), createElement(ToastHost)) : null; }
  const router = createMemoryRouter([{ path: '*', element: createElement(Later) }], { initialEntries: ['/now'] });
  const m = await mount(t, () => createElement(RouterProvider, { router }));
  m.net.on(`GET /api/now?since=${midnight()}`, () => board);
  m.net.on('POST /api/undo/cA', () => ({ ok: true, changeId: 'c-undo' }));
  m.net.on('POST /api/undo/cB', () => ({ ok: true, changeId: 'c-undo2' }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }); show(true); });
  await m.settle();
  const input = () => find(m.box, (n) => n.nodeName === 'INPUT') as Node_;
  const form = () => find(m.box, (n) => n.nodeName === 'FORM')!;
  const type = (value: string) => act(async () => { props(input()).onChange({ target: { value }, currentTarget: input() }); });
  const enter = () => act(async () => { props(form()).onSubmit({ preventDefault() {} }); });
  const button = (label: string) => byText(m.box, 'button', label);
  /** Sends an idea whose POST is held open until answered, then answered. */
  const send = async (words: string, changeId: string) => {
    let answer: (r: Response) => void = () => {};
    m.net.on('POST /api/ideas', () => new Promise<Response>((r) => { answer = r; }));
    await type(words); await enter();
    await act(async () => { answer(recorded({ id: 'i' }, changeId)); });
    await m.settle();
  };
  return { ...m, input, type, button, send };
}

test('Undo with other words in the input keeps them, shows the idea on a line, and "Put it back" gives both back', async (t) => {
  const m = await now(t);
  await m.send('Add dark mode', 'cA');
  assert.equal(props(m.input()).value, '');
  await m.type('Faster search');
  await press(m.button('Undo')); await m.settle();
  assert.equal(props(m.input()).value, 'Faster search');
  assert.match(m.view(), /Your idea: Add dark mode/);
  const b = m.button('Put it back')!;
  assert.ok(b);
  assert.ok(props(b).className.includes('min-h-target'));
  assert.ok(!/#[0-9a-f]{3,6}\b|rgb\(/i.test(props(b).className));
  await press(b); await m.settle();
  assert.equal(props(m.input()).value, 'Faster search Add dark mode');
  assert.doesNotMatch(m.view(), /Your idea:/);
  assert.equal(m.button('Put it back'), undefined);
});

test('"Put it back" into an emptied input puts the idea alone there', async (t) => {
  const m = await now(t);
  await m.send('Add dark mode', 'cA');
  await m.type('Faster search');
  await press(m.button('Undo')); await m.settle();
  await m.type('');
  await press(m.button('Put it back')); await m.settle();
  assert.equal(props(m.input()).value, 'Add dark mode');
  assert.doesNotMatch(m.view(), /Your idea:/);
});

test('Undo with an empty input puts the words back and shows no extra line', async (t) => {
  const m = await now(t);
  await m.send('Add dark mode', 'cA');
  await press(m.button('Undo')); await m.settle();
  assert.equal(props(m.input()).value, 'Add dark mode');
  assert.doesNotMatch(m.view(), /Your idea:/);
  assert.equal(m.button('Put it back'), undefined);
});

test('the line is replaced by the next Undo and goes away when something is sent', async (t) => {
  const m = await now(t);
  await m.send('Add dark mode', 'cA');
  await m.type('Faster search');
  await press(m.button('Undo')); await m.settle();
  await m.type('');
  await m.send('Second idea', 'cB');
  assert.doesNotMatch(m.view(), /Your idea:/, 'sending clears the line');
  await m.type('Other words');
  await press(m.button('Undo')); await m.settle();
  assert.match(m.view(), /Your idea: Second idea/);
  assert.equal((m.view().match(/Your idea:/g) ?? []).length, 1);
  assert.equal(props(m.input()).value, 'Other words');
});
