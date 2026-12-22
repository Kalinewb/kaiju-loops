// What moved since the owner last looked: the pure comparison behind the "new" mark.
import test from 'node:test';
import assert from 'node:assert/strict';
import { newCardIds, seenOf } from '../shared/board-new.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Stage } from '../shared/flow.ts';

const card = (id: string, stage: Stage): BoardCard => ({ id, stage, priority: 'medium', title: id, projectName: 'P', status: { tech: 't', plain: 'p' } });

test('seenOf: each card id with its stage', () => {
  assert.deepEqual(seenOf([card('a', 'ready'), card('b', 'building')]), { a: 'ready', b: 'building' });
  assert.deepEqual(seenOf([]), {});
});

test('a first visit (no snapshot) marks nothing', () => {
  assert.equal(newCardIds([card('a', 'ready')], null).size, 0);
});

test('a card not in the snapshot or in another stage is new; an unchanged one is not', () => {
  const seen = { same: 'ready', moved: 'ready' } as const;
  const cards = [card('same', 'ready'), card('moved', 'building'), card('fresh', 'ready')];
  assert.deepEqual([...newCardIds(cards, seen)].sort(), ['fresh', 'moved']);
});

test('an id like "constructor" is not mistaken for a remembered card', () => {
  assert.deepEqual([...newCardIds([card('constructor', 'ready')], {})], ['constructor']);
});
