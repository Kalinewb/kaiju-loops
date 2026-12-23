// The Now board: a card that moves to another column is seen arriving there (docs/UX.md, "Show what changed").
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, useState } from 'react';
import { MemoryRouter } from 'react-router';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Stage } from '../shared/flow.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { movedCardIds } = await import('../web/src/lib/moved-cards.ts');
const START = new Date(2026, 11, 20).getTime();

const card = (id: string, stage: Stage): BoardCard => ({
  id, stage, priority: 'medium', title: `Title of ${id}`, projectName: 'Notch', status: { tech: 'tech', plain: 'plain' },
});

async function board(t: TestContext, initial: BoardCard[], opts: { width?: number; saved?: Record<string, string> } = {}) {
  let set: (cards: BoardCard[]) => void = () => {};
  function Host() {
    const [cards, setCards] = useState(initial);
    set = setCards;
    return createElement(Board, { cards, onOpen: () => {}, since: START });
  }
  const m = await mount(t, () => createElement(Host), { me: null, ...opts });
  return { ...m, update: (cards: BoardCard[]) => act(async () => set(cards)) };
}
const all = (box: Node_) => box.all() as Node_[];
const button = (box: Node_, id: string) => find(box, (n) => n.nodeName === 'BUTTON' && new RegExp(`Title of ${id}(?!\\d)`).test(n.textContent))!;
const moving = (box: Node_) => all(box).filter((n) => /\benter-card\b/.test(n.attributes.class ?? '')).map((n) => n.textContent.match(/Title of (\w\d)/)![1]).sort();
const column = (box: Node_, name: string) => find(box, (n) => n.attributes['data-pick'] === `the ${name} column`)!;
const toggle = (box: Node_) => find(box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] !== undefined)!;
const row = (box: Node_, name: string) => find(box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-expanded'] !== undefined && n.textContent.startsWith(name))!;

const before = [card('a1', 'ready'), card('a2', 'ready'), card('b1', 'building')];
const after = [card('a1', 'building'), card('a2', 'ready'), card('b1', 'building')];

test('moved: only a card known in both answers whose stage is another one', () => {
  assert.deepEqual([...movedCardIds(before, [...after, card('n1', 'ready')])], ['a1']);
  assert.deepEqual([...movedCardIds([], after)], []);
  assert.deepEqual([...movedCardIds(before, before)], []);
});

test('a card that goes to another column has the class there, and the others do not', async (t) => {
  const m = await board(t, before);
  await m.update(after);
  assert.deepEqual(moving(m.box), ['a1']);
  assert.ok(button(column(m.box, 'Building'), 'a1'), 'it is in its new column');
});

test('no card moves on the first load or when it was not known before', async (t) => {
  const m = await board(t, before);
  assert.deepEqual(moving(m.box), []);
  await m.update([...before, card('n1', 'tests')]);
  assert.deepEqual(moving(m.box), []);
});

test('"and N more" moves nothing, also not a card that moved out of sight', async (t) => {
  const ready = ['r1', 'r2', 'r3', 'r4'].map((id) => card(id, 'ready'));
  const m = await board(t, [...ready, card('m1', 'building')]);
  await m.update([...ready, card('m1', 'ready')]);
  assert.equal(button(m.box, 'm1'), undefined);
  await press(toggle(m.box));
  assert.ok(button(m.box, 'm1'));
  assert.deepEqual(moving(m.box), []);
});

test('phone: opening a row moves nothing, also not a card that moved into it while it was closed', async (t) => {
  const m = await board(t, before, { width: 390 });
  await m.update([card('a1', 'tests'), card('a2', 'ready'), card('b1', 'building')]);
  assert.equal(button(m.box, 'a1'), undefined);
  await press(row(m.box, 'Tests'));
  assert.ok(button(m.box, 'a1'));
  assert.deepEqual(moving(m.box), []);
});

test('the next answer without a move takes the class away, and a second move brings it back', async (t) => {
  const m = await board(t, before);
  await m.update(after);
  await m.update(after.map((c) => ({ ...c })));
  assert.deepEqual(moving(m.box), []);
  await m.update([card('a1', 'tests'), card('a2', 'ready'), card('b1', 'building')]);
  assert.deepEqual(moving(m.box), ['a1']);
});

test('the mark "new" is the same with and without the move', async (t) => {
  const saved = { 'vibmngr-seen-cards': JSON.stringify({ a1: 'ready', a2: 'ready', b1: 'ready' }) };
  const marked = (box: Node_) => ['a1', 'a2', 'b1'].filter((id) => button(box, id).textContent.includes('new'));
  const fresh = await board(t, after, { saved });
  assert.deepEqual(moving(fresh.box), []);
  const expected = marked(fresh.box);
  assert.deepEqual(expected, ['a1', 'b1']);
  const seen = await board(t, before, { saved });
  await seen.update(after);
  assert.deepEqual(moving(seen.box), ['a1']);
  assert.deepEqual(marked(seen.box), expected);
});

test('the keyboard stays on the card that had it when a card above it moves away', async (t) => {
  const m = await board(t, before);
  const held = button(m.box, 'a2');
  (held as any).focus();
  await m.update(after);
  assert.equal(button(m.box, 'a2'), held, 'the same control, not a new one in its place');
  assert.ok(held.isConnected);
  assert.equal((m.box.ownerDocument as any).activeElement, held);
});

test('choosing another project moves nothing, also when its answer was read before', async (t) => {
  const m = await mount(t, () => createElement(MemoryRouter, null, createElement(NowScreen)), {});
  const none = { tech: 'none', plain: 'None.' };
  const answer = (cards: BoardCard[]) => ({ projects: 2, since: 0, cards, red: [], stopped: [], moves: [], figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 } });
  const since = new Date().setHours(0, 0, 0, 0);
  m.net.on('GET /api/projects', () => ({ projects: [{ id: 'p1', values: { name: 'One' } }] }));
  m.net.on(`GET /api/now?since=${since}`, () => answer(before));
  m.net.on(`GET /api/now?since=${since}&project=p1`, () => answer(after));
  const { setScope } = await import('../web/src/lib/scope.ts');
  const { refreshAll } = await import('../web/src/lib/resource.ts');
  const choose = async (id: string) => { await act(async () => setScope(id)); await m.settle(); };
  await act(async () => refreshAll());
  await m.settle();
  for (const id of ['all', 'p1', 'all', 'p1']) {
    await choose(id);
    assert.ok(button(m.box, 'a1'), `the board of ${id} is shown`);
    assert.deepEqual(moving(m.box), [], id);
  }
});

test('the entrance uses the duration already there, and E-ink and reduced motion switch it off', () => {
  const read = (name: string) => readFileSync(new URL(`../web/src/styles/${name}`, import.meta.url), 'utf8');
  assert.match(read('index.css'), /^\.enter-card \{ animation: enter-toast var\(--dur-base\) ease-out; \}$/m);
  const tokens = read('tokens.css');
  assert.match(tokens, /\.t-eink \* \{[^}]*animation: none !important/);
  assert.match(tokens, /prefers-reduced-motion: reduce\)\s*\{\s*\* \{[^}]*animation: none !important/);
  assert.equal(read('index.css').match(/animation: none/g), null);
});
