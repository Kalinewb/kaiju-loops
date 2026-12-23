// The Now board: "and N more" is a button that lists the rest of a column, and "Show fewer" takes it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Stage } from '../shared/flow.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const START = new Date(2026, 11, 20).getTime();

const many = (n: number, stage: Stage = 'ready', prefix = 'r'): BoardCard[] => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}${i + 1}`, stage, priority: 'medium', title: `Title of ${prefix}${i + 1}`, projectName: 'Notch',
  status: { tech: 'job leased', plain: 'working on it' },
}));
const names = (n: number, prefix = 'r') => many(n, 'ready', prefix).map((c) => c.id);

/** Draws the board and hands back `update`, which gives it new cards the way a fresh load does. */
async function board(t: TestContext, initial: BoardCard[], opts: { width?: number; saved?: Record<string, string> } = {}) {
  const opened: string[] = [];
  let set: (cards: BoardCard[]) => void = () => {};
  function Host() {
    const [cards, setCards] = useState(initial);
    set = setCards;
    return createElement(Board, { cards, onOpen: (id: string) => { opened.push(id); }, since: START });
  }
  const m = await mount(t, () => createElement(Host), { me: null, ...opts });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  return { ...m, opened, update: (cards: BoardCard[]) => act(async () => set(cards)) };
}
const column = (box: Node_, name: string) => find(box, (n) => n.attributes['data-pick'] === `the ${name} column`)!;
const shown = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Title of')).map((n) => n.textContent.match(/Title of ([a-z]\d+)/)![1]);
// The button under the cards: the only one with an aria-label (a card has none, a phone row has none).
const toggle = (box: Node_) => find(box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-label'] !== undefined);
const says = (b: Node_ | undefined, text: string, expanded: boolean, name = 'Ready') => {
  assert.ok(b, 'a button under the cards');
  assert.equal(b.textContent, text);
  assert.equal(b.attributes['aria-label'], `${text} in ${name}`);
  assert.equal(b.attributes['aria-expanded'], String(expanded));
  assert.match(b.attributes.class, /\bmin-h-target\b/);
};

test('"and N more" lists every card in order, "Show fewer" goes back to four, on the same button', async (t) => {
  const m = await board(t, many(7));
  const button = toggle(m.box)!;
  assert.deepEqual(shown(m.box), names(4));
  says(button, 'and 3 more', false);
  await press(button);
  assert.deepEqual(shown(m.box), names(7));
  assert.ok(toggle(m.box) === button, 'the same button after opening');
  says(button, 'Show fewer', true);
  await press(button);
  assert.deepEqual(shown(m.box), names(4));
  assert.ok(toggle(m.box) === button, 'the same button after closing');
  says(button, 'and 3 more', false);
  assert.deepEqual(m.opened, []);
  assert.deepEqual(m.net.sent.filter((r) => r.method !== 'GET'), []);
});

test('each column opens on its own, and new cards keep an open column open', async (t) => {
  const building = many(6, 'building', 'b');
  const m = await board(t, [...many(7), ...building]);
  await press(toggle(column(m.box, 'Ready')));
  assert.deepEqual(shown(column(m.box, 'Ready')), names(7));
  assert.deepEqual(shown(column(m.box, 'Building')), names(4, 'b'));
  says(toggle(column(m.box, 'Building')), 'and 2 more', false, 'Building');
  await m.update([...many(9), ...building]);
  assert.deepEqual(shown(column(m.box, 'Ready')), names(9));
  says(toggle(column(m.box, 'Ready')), 'Show fewer', true);
  assert.deepEqual(shown(column(m.box, 'Building')), names(4, 'b'));
});

test('exactly four cards draw no button', async (t) => {
  const m = await board(t, many(4));
  assert.deepEqual(shown(m.box), names(4));
  assert.equal(toggle(m.box) === undefined, true);
});

test('phone: an open row has the same button', async (t) => {
  const m = await board(t, many(7), { width: 390 });
  assert.equal(toggle(m.box) === undefined, true);
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.startsWith('Ready')));
  const button = toggle(m.box)!;
  says(button, 'and 3 more', false);
  await press(button);
  assert.deepEqual(shown(m.box), names(7));
  assert.ok(toggle(m.box) === button, 'the same button after opening');
  says(button, 'Show fewer', true);
  await press(button);
  assert.deepEqual(shown(m.box), names(4));
  assert.ok(toggle(m.box) === button, 'the same button after closing');
  assert.deepEqual(m.opened, []);
});

test('phone: a row showing all its cards stays open when new data would open another row', async (t) => {
  const tests = many(6, 'tests', 't');
  const m = await board(t, tests, { width: 390 });
  await press(toggle(m.box));
  await m.update([...tests, ...many(1, 'building', 'b')]);
  assert.deepEqual(shown(column(m.box, 'Tests')), names(6, 't'));
  says(toggle(column(m.box, 'Tests')), 'Show fewer', true, 'Tests');
});

test('E-ink keeps its pages and has no such button', async (t) => {
  const m = await board(t, many(7), { saved: { 'vibmngr-appearance': 'eink' } });
  assert.deepEqual(shown(m.box), names(4));
  assert.match(m.view(), /Page 1 of 2/);
  assert.equal(m.view().includes(' more'), false);
  assert.equal((m.box.all() as Node_[]).some((n) => n.attributes['aria-expanded'] !== undefined), false);
  await press(byText(m.box, 'button', 'Next page'));
  assert.deepEqual(shown(m.box), names(7).slice(4));
});
