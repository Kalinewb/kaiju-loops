import test from 'node:test';
import assert from 'node:assert/strict';
import type { BoardCard } from '../shared/board.ts';
import { todayLine } from '../shared/today-line.ts';

const since = 1000;
const card = (projectName: string, mergedAt: number | undefined, stage: BoardCard['stage'] = 'merged'): BoardCard =>
  ({ id: `${projectName}${mergedAt}${Math.random()}`, stage, priority: 'low', title: 't', projectName, status: { tech: 's', plain: 's' }, ...(mergedAt === undefined ? {} : { mergedAt }) });

test('nothing merged', () => {
  assert.equal(todayLine([], 0, since), 'Today: nothing has merged yet · nothing waits for you');
  assert.equal(todayLine([card('Notch', undefined, 'ready')], 0, since), 'Today: nothing has merged yet · nothing waits for you');
});
test('one project: no split', () => {
  assert.equal(todayLine([card('Notch', 1000), card('Notch', 2000)], 1, since), 'Today: 2 merged · 1 thing waits for you');
});
test('two projects, by count then name', () => {
  const cards = [card('Notch', 1500), ...Array.from({ length: 3 }, () => card('Kaiju Planner', 1500)), card('Alpha', 1500)];
  assert.equal(todayLine(cards, 3, since), 'Today: 5 merged (Kaiju Planner 3, Alpha 1, Notch 1) · 3 things wait for you');
});
test("yesterday's merge is ignored", () => {
  assert.equal(todayLine([card('Notch', 999), card('Notch', 1200)], 0, since), 'Today: 1 merged · nothing waits for you');
});
