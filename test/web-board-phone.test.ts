// The Now board on a phone: five rows with counts that open (docs/design/screens.md, Phone).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press, resize } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Stage } from '../shared/flow.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');
const START = new Date(2026, 11, 20).getTime();

const card = (id: string, stage: Stage): BoardCard => ({
  id, stage, priority: 'medium', title: `Title of ${id}`, projectName: 'Notch',
  status: { tech: 'job leased', plain: 'working on it' },
});

async function board(t: TestContext, cards: BoardCard[], onOpen: (id: string) => void = () => {}) {
  const m = await mount(t, () => createElement(Board, { cards, onOpen, since: START }), { me: null, width: 390 });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'guided' }));
  return m;
}
const sections = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'SECTION');
const shown = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Title of')).map((n) => n.textContent.match(/Title of ([a-z]\d)/)![1]);
const row = (box: Node_, name: string) => find(box, (n) => n.nodeName === 'BUTTON' && n.attributes['aria-expanded'] !== undefined && n.textContent.startsWith(name))!;
const cards = [card('r1', 'ready'), card('r2', 'ready'), card('t1', 'tests'), card('t2', 'tests'), card('m1', 'merged'), card('w1', 'building')];
cards[4]!.mergedAt = START + 1000;

test('phone: five rows in board order with their counts, only the first non-empty of Building/Tests/Review open', async (t) => {
  const m = await board(t, cards);
  assert.deepEqual(sections(m.box).map((s) => s.attributes['data-pick']), ['Ready', 'Building', 'Tests', 'Review', 'Merged today'].map((n) => `the ${n} column`));
  assert.deepEqual(sections(m.box).map((s) => s.textContent.match(/^\D+\d+/)![0]), ['Ready 2', 'Building 1', 'Tests 2', 'Review 0', 'Merged today 1']);
  assert.deepEqual(shown(m.box), ['w1']);
  assert.equal(row(m.box, 'Building').attributes['aria-expanded'], 'true');
  assert.equal(row(m.box, 'Tests').attributes['aria-expanded'], 'false');
});

test('phone: pressing Ready shows its cards and sets aria-expanded, pressing again hides them', async (t) => {
  const m = await board(t, cards);
  await press(row(m.box, 'Ready'));
  assert.equal(row(m.box, 'Ready').attributes['aria-expanded'], 'true');
  assert.deepEqual(shown(m.box), ['r1', 'r2', 'w1']);
  await press(row(m.box, 'Ready'));
  assert.equal(row(m.box, 'Ready').attributes['aria-expanded'], 'false');
  assert.deepEqual(shown(m.box), ['w1']);
});

test('phone: an empty stage is plain text with its count, not a button', async (t) => {
  const m = await board(t, cards);
  assert.equal(byText(m.box, 'button', 'Review 0'), undefined);
  const review = find(m.box, (n) => n.attributes['data-pick'] === 'the Review column')!;
  assert.equal(review.textContent, 'Review 0');
  assert.equal((review.all() as Node_[]).some((n) => n.nodeName === 'BUTTON'), false);
});

test('phone: with nothing building, the first stage with cards opens; a card still reports its id', async (t) => {
  const opened: string[] = [];
  const m = await board(t, cards.filter((c) => c.id !== 'w1'), (id) => opened.push(id));
  assert.deepEqual(shown(m.box), ['t1', 't2']);
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes('Title of t2')));
  assert.deepEqual(opened, ['t2']);
});

test('phone: back at 1200 the five columns return with every column showing its cards', async (t) => {
  const m = await board(t, cards);
  await resize(1200);
  assert.equal((m.box.all() as Node_[]).some((n) => n.attributes['aria-expanded'] !== undefined), false);
  assert.deepEqual(shown(m.box).sort(), ['m1', 'r1', 'r2', 't1', 't2', 'w1']);
  assert.match(find(m.box, (n) => n.attributes['data-pick'] === 'the Review column')!.textContent, /Nothing here\./);
});
