// The Now board: a card's assignee line follows the mode and is absent on a merged card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Mode } from '../shared/api.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const START = new Date(2026, 11, 20).getTime();

const cards: BoardCard[] = [
  { id: 'N-1', stage: 'building', priority: 'medium', title: 'Title of N-1', projectName: 'Notch', status: { tech: 'building', plain: 'Being built' },
    assignee: { tech: 'engineer · Ada · strong', plain: 'Ada' } },
  { id: 'N-2', stage: 'merged', priority: 'medium', title: 'Title of N-2', projectName: 'Notch', status: { tech: 'merged', plain: 'Done' }, mergedAt: START + 1000 },
];

async function board(t: TestContext, mode: Mode) {
  const m = await mount(t, () => createElement(Board, { cards, onOpen: () => {}, since: START }), { me: null });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  return m;
}
const button = (box: Node_, id: string) => find(box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(`Title of ${id}`))!;

test('Simple mode shows the name, not the technical line', async (t) => {
  const m = await board(t, 'simple');
  const text = button(m.box, 'N-1').textContent;
  assert.match(text, /Ada/);
  assert.equal(text.includes('engineer · Ada · strong'), false);
});

test('Advanced mode shows template, name and tier', async (t) => {
  const m = await board(t, 'advanced');
  assert.match(button(m.box, 'N-1').textContent, /engineer · Ada · strong/);
});

test('a merged card shows no assignee line', async (t) => {
  const m = await board(t, 'simple');
  assert.equal(find(button(m.box, 'N-2'), (n) => n.attributes['data-pick'] === 'who has it'), undefined);
  assert.equal(find(button(m.box, 'N-1'), (n) => n.attributes['data-pick'] === 'who has it')!.textContent, 'Ada');
});
