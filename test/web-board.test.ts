// The Now board: which cards sit in which column, what a card says in each mode, and E-ink's pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { byText, createElement, find, mount, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { PRIORITY_LETTER, boardColumns } from '../shared/board.ts';
import type { BoardCard } from '../shared/board.ts';
import type { Mode } from '../shared/api.ts';
import type { Stage } from '../shared/flow.ts';

const { Board } = await import('../web/src/screens/now/Board.tsx');

const START = new Date(2026, 11, 20).getTime();

const card = (id: string, stage: Stage, more: Partial<BoardCard> = {}): BoardCard => ({
  id, stage, priority: 'medium', title: `Title of ${id}`, projectName: 'Notch',
  status: { tech: `job ${stage} leased`, plain: `${stage} for a while` }, ...more,
});
const ids = (cards: BoardCard[], name: string) => boardColumns(cards, START).find((c) => c.name === name)!.cards.map((c) => c.id);

async function board(t: TestContext, cards: BoardCard[], opts: { mode?: Mode; saved?: Record<string, string>; onOpen?: (id: string) => void } = {}) {
  const m = await mount(t, () => createElement(Board, { cards, onOpen: opts.onOpen ?? (() => {}), since: START }), { me: null, saved: opts.saved });
  const { setMe } = await import('../web/src/lib/me.ts');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }));
  return m;
}
const column = (box: Node_, name: string) => find(box, (n) => n.attributes['data-pick'] === `the ${name} column`)!;
const cardsIn = (box: Node_) => (box.all() as Node_[]).filter((n) => n.nodeName === 'BUTTON' && n.textContent.includes('Title of'));
const many = (n: number) => Array.from({ length: n }, (_, i) => card(`N-${i + 1}`, 'ready'));

test('columns: five in order, each keeping the given order, with merging under Review', () => {
  const cards = [card('b', 'ready'), card('r2', 'merging'), card('a', 'ready'), card('r1', 'review'), card('t', 'tests'), card('w', 'building')];
  assert.deepEqual(boardColumns(cards, START).map((c) => c.name), ['Ready', 'Building', 'Tests', 'Review', 'Merged today']);
  assert.deepEqual(ids(cards, 'Ready'), ['b', 'a']);
  assert.deepEqual(ids(cards, 'Building'), ['w']);
  assert.deepEqual(ids(cards, 'Tests'), ['t']);
  assert.deepEqual(ids(cards, 'Review'), ['r2', 'r1']);
});

test('columns: ideas being shaped, held and dropped tasks are not shown', () => {
  const cards = [card('a', 'triage'), card('b', 'held'), card('c', 'dropped')];
  assert.deepEqual(boardColumns(cards, START).flatMap((c) => c.cards), []);
});

test('Merged today: from the start of the day on, not before it and not without a time', () => {
  const cards = [
    card('at', 'merged', { mergedAt: START }), card('before', 'merged', { mergedAt: START - 1 }),
    card('later', 'merged', { mergedAt: START + 60_000 }), card('unknown', 'merged'),
  ];
  assert.deepEqual(ids(cards, 'Merged today'), ['at', 'later']);
});

test('priority letters carry their full word', () => {
  assert.deepEqual(Object.values(PRIORITY_LETTER).map((p) => `${p.letter} ${p.word}`), ['C Critical', 'H High', 'M Medium', 'L Low']);
});

test('Board: total counts, at most four cards, "and N more", and "Nothing here." when empty', async (t) => {
  const m = await board(t, [...many(7), card('N-9', 'building')]);
  const ready = column(m.box, 'Ready');
  assert.match(ready.textContent, /^Ready 7/);
  assert.equal(cardsIn(ready).length, 4);
  assert.match(ready.textContent, /and 3 more$/);
  assert.match(column(m.box, 'Building').textContent, /^Building 1/);
  assert.equal(column(m.box, 'Building').textContent.includes('more'), false);
  for (const name of ['Tests', 'Review', 'Merged today']) assert.equal(column(m.box, name).textContent, `${name} 0Nothing here.`);
});

test('Board: exactly four cards need no "and N more"', async (t) => {
  const m = await board(t, many(4));
  assert.equal(cardsIn(m.box).length, 4);
  assert.equal(m.view().includes(' more'), false);
});

const failed = card('N-153', 'tests', {
  priority: 'critical', status: { tech: 'checks queued', plain: 'waiting for the tests' },
  problem: { tech: './dev/hosting.sh exit 1', plain: 'the tests did not pass' },
});

test('Simple: no ids and no technical wording; the chip names the priority and the problem says it is one', async (t) => {
  const m = await board(t, [failed]);
  assert.match(m.view(), /Notch · waiting for the tests/);
  assert.match(m.view(), /Problem: the tests did not pass/);
  for (const hidden of ['N-153 ', 'checks queued', 'hosting.sh']) assert.equal(m.view().includes(hidden), false, hidden);
  assert.equal(m.view().replace('Title of N-153', '').includes('N-153'), false);
  const chip = find(m.box, (n) => n.attributes.role === 'img')!;
  assert.equal(chip.textContent, 'C');
  assert.equal(chip.attributes.title, 'Critical');
  assert.equal(chip.attributes['aria-label'], 'Critical');
});

test('Advanced: the id and the technical wording', async (t) => {
  const m = await board(t, [failed], { mode: 'advanced' });
  assert.match(m.view(), /CN-153/);
  assert.match(m.view(), /Notch · checks queued/);
  assert.match(m.view(), /Problem: \.\/dev\/hosting\.sh exit 1/);
  assert.equal(m.view().includes('waiting for the tests'), false);
});

test('a merged card says when it merged', async (t) => {
  const m = await board(t, [card('N-128', 'merged', { mergedAt: new Date(2026, 11, 20, 16, 3).getTime() })]);
  assert.match(m.view(), /merged for a while · 16:03/);
});

test('pressing a card, a 44 px button, opens it by id', async (t) => {
  const opened: string[] = [];
  const m = await board(t, many(2), { onOpen: (id) => opened.push(id) });
  const second = cardsIn(m.box)[1];
  assert.match(second.attributes.class, /\bmin-h-target\b/);
  await press(second);
  assert.deepEqual(opened, ['N-2']);
});

test('E-ink: a long column is paged four at a time instead of cut off', async (t) => {
  const opened: string[] = [];
  const m = await board(t, many(6), { saved: { 'vibmngr-appearance': 'eink' }, onOpen: (id) => opened.push(id) });
  assert.equal(cardsIn(m.box).length, 4);
  assert.match(m.view(), /Page 1 of 2/);
  assert.equal(m.view().includes(' more'), false);
  await press(byText(m.box, 'button', 'Next page'));
  assert.match(m.view(), /Page 2 of 2/);
  assert.equal(cardsIn(m.box).length, 2);
  await press(cardsIn(m.box)[0]);
  assert.deepEqual(opened, ['N-5']);
});
