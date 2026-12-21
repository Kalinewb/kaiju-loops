// The line "Your idea: <words>" in the Ask box is a polite live region that is always in the page: empty until an idea
// is taken back by Undo, then the same element holds the words, so a screen reader says them. "Put it back" sits
// beside it, never inside it (a button in a status region is read again on every change).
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
  const ask = () => find(m.box, (n) => n.attributes['data-pick'] === 'the Ask box') as Node_;
  const input = () => find(ask(), (n) => n.nodeName === 'INPUT') as Node_;
  const form = () => find(ask(), (n) => n.nodeName === 'FORM')!;
  const type = (value: string) => act(async () => { props(input()).onChange({ target: { value }, currentTarget: input() }); });
  const enter = () => act(async () => { props(form()).onSubmit({ preventDefault() {} }); });
  const button = (label: string) => byText(m.box, 'button', label);
  /** Every polite live region drawn in the Ask box right now. */
  const statuses = () => (ask().all() as Node_[]).filter((n) => n.attributes['aria-live'] === 'polite');
  const send = async (words: string, changeId: string) => {
    let answer: (r: Response) => void = () => {};
    m.net.on('POST /api/ideas', () => new Promise<Response>((r) => { answer = r; }));
    await type(words); await enter();
    await act(async () => { answer(recorded({ id: 'i' }, changeId)); });
    await m.settle();
  };
  return { ...m, ask, input, type, button, statuses, send };
}

test('the idea line is an empty live region before any idea is taken back, and the same element then holds the words', async (t) => {
  const m = await now(t);
  // Nothing typed, asked or sent yet: the only live region in the Ask box is the idea line's, and it is empty.
  assert.equal(m.statuses().length, 1, 'one live region is drawn in the Ask box from the start');
  const line = m.statuses()[0];
  assert.equal(line.textContent, '');
  assert.equal(line.isConnected, true);
  assert.equal((m.ask().all() as Node_[]).filter((n) => n.attributes.role === 'status').length, 0, 'at rest the Ask box has no role=status node');
  assert.equal(m.button('Put it back'), undefined);
  assert.doesNotMatch(m.view(), /Your idea:/);

  await m.send('Add dark mode', 'cA');
  assert.equal(line.isConnected, true, 'the region stays in the page while an idea is saved');
  assert.equal(line.textContent, '');
  await m.type('Faster search');
  await press(m.button('Undo')); await m.settle();

  // The same element, not a new one, now holds the words.
  assert.equal(line.isConnected, true);
  assert.ok(m.statuses().includes(line), 'the element drawn at the start is still the live region');
  assert.equal(line.textContent, 'Your idea: Add dark mode');
  assert.equal(m.statuses().filter((n) => n.textContent.includes('Your idea:')).length, 1);
  assert.ok(props(line).className.includes('[overflow-wrap:anywhere]'), 'long words still wrap');

  const b = m.button('Put it back')!;
  assert.ok(b);
  assert.equal(m.ask().contains(b), true);
  assert.equal(line.contains(b), false, 'the button is not inside the live region');
  assert.equal(b.closest('[aria-live]'), null, 'no live region is around the button');
  assert.equal(line.all().some((n) => n.nodeName === 'BUTTON'), false);

  await press(b); await m.settle();
  assert.equal(props(m.input()).value, 'Faster search Add dark mode');
  assert.equal(line.isConnected, true, 'the region is still in the page after Put it back');
  assert.ok(m.statuses().includes(line));
  assert.equal(line.textContent, '');
  assert.equal(m.button('Put it back'), undefined);
});

test('a second idea taken back is said by the same element, and sending empties it without removing it', async (t) => {
  const m = await now(t);
  const line = m.statuses()[0];
  await m.send('Add dark mode', 'cA');
  await m.type('Faster search');
  await press(m.button('Undo')); await m.settle();
  assert.equal(line.textContent, 'Your idea: Add dark mode');
  await m.type('');
  await m.send('Second idea', 'cB');
  assert.equal(line.isConnected, true);
  assert.equal(line.textContent, '', 'sending clears the line');
  await m.type('Other words');
  await press(m.button('Undo')); await m.settle();
  assert.equal(line.isConnected, true);
  assert.equal(line.textContent, 'Your idea: Second idea');
  assert.equal(line.contains(m.button('Put it back')), false);
});

test('Undo with an empty input puts the words back in the input and leaves the live region empty', async (t) => {
  const m = await now(t);
  const line = m.statuses()[0];
  await m.send('Add dark mode', 'cA');
  await press(m.button('Undo')); await m.settle();
  assert.equal(props(m.input()).value, 'Add dark mode');
  assert.equal(line.isConnected, true);
  assert.equal(line.textContent, '');
});
