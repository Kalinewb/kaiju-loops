// A paged list can name its items, so an E-ink reader keeps their card when one above it leaves the column.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const { Paged } = await import('../web/src/components/Paged.tsx');
const EINK = { 'vibmngr-appearance': 'eink' };

const card = (id: string): BoardCard => ({
  id, stage: 'ready', priority: 'medium', title: `Title of ${id}`, projectName: 'Notch', status: { tech: 'tech', plain: 'plain' },
});

async function list<T>(t: TestContext, initial: T[], draw: (items: T[]) => ReturnType<typeof createElement>) {
  let set: (items: T[]) => void = () => {};
  function Host() {
    const [items, setItems] = useState(initial);
    set = setItems;
    return draw(items);
  }
  const m = await mount(t, () => createElement(Host), { me: null, saved: EINK });
  return { ...m, update: (items: T[]) => act(async () => set(items)) };
}

test('E-ink: the keyboard stays on the third card of a column when the first one leaves', async (t) => {
  const cards = ['r1', 'r2', 'r3', 'r4', 'r5'].map(card);
  const m = await list(t, cards, (c) => createElement(Board, { cards: c, onOpen: () => {}, since: 0 }));
  const button = (id: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(`Title of ${id}`))!;
  const held = button('r3');
  (held as any).focus();
  await m.update(cards.slice(1));
  assert.equal(button('r3'), held, 'the same control, not a new one in its place');
  assert.ok(held.isConnected);
  assert.equal((m.box.ownerDocument as any).activeElement, held);
  assert.ok(button('r5'), 'the page is filled up from the next one');
});

test('without keyOf a paged list still goes by place', async (t) => {
  const m = await list(t, ['one', 'two', 'three'], (items) =>
    createElement(Paged<string>, { items, pageSize: 2, label: 'Words', children: (x: string) => x }));
  const rows = () => (m.box.all() as Node_[]).filter((n) => n.nodeName === 'LI');
  const [first, second] = rows();
  assert.deepEqual(rows().map((n) => n.textContent), ['one', 'two']);
  await m.update(['two', 'three']);
  assert.deepEqual(rows().map((n) => n.textContent), ['two', 'three']);
  assert.ok(rows()[0] === first && rows()[1] === second);
  assert.ok(!m.view().includes('Next page'), 'one page has no page buttons');
});
