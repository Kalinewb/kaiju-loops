// The Now board: a card is seen moving only when it changes column; review and merging share one (docs/UX.md, "Show what changed").
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Stage } from '../shared/flow.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const { movedCardIds } = await import('../web/src/lib/moved-cards.ts');

const card = (id: string, stage: Stage): BoardCard => ({
  id, stage, priority: 'medium', title: `Title of ${id}`, projectName: 'Notch', status: { tech: 'tech', plain: 'plain' },
});

test('moved: by the column shown, not by the stage', () => {
  const moved = (from: Stage, to: Stage) => [...movedCardIds([card('a1', from)], [card('a1', to)])];
  assert.deepEqual(moved('review', 'merging'), []);
  assert.deepEqual(moved('merging', 'review'), []);
  assert.deepEqual(moved('tests', 'review'), ['a1']);
  assert.deepEqual(moved('tests', 'merging'), ['a1']);
});

test('on the board a card that starts merging stays still, and one that reaches Review arrives there', async (t) => {
  let set: (cards: BoardCard[]) => void = () => {};
  function Host() {
    const [cards, setCards] = useState([card('a1', 'review'), card('b1', 'tests')]);
    set = setCards;
    return createElement(Board, { cards, onOpen: () => {}, since: 0 });
  }
  const m = await mount(t, () => createElement(Host), { me: null });
  await act(async () => set([card('a1', 'merging'), card('b1', 'review')]));
  const review = find(m.box, (n) => n.attributes['data-pick'] === 'the Review column')!;
  const entering = (review.all() as Node_[]).filter((n) => /\benter-card\b/.test(n.attributes.class ?? ''));
  assert.equal(entering.length, 1);
  assert.match(entering[0]!.textContent, /Title of b1/);
});
