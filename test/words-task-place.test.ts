import test from 'node:test';
import assert from 'node:assert/strict';
import { boardColumnName } from '../shared/board.ts';
import { words } from '../shared/words.ts';

const BOARD_STAGES = ['ready', 'building', 'tests', 'review', 'merging', 'merged'];
const OFF_BOARD: Record<string, string> = { triage: 'an idea being shaped', held: 'on hold', dropped: 'dropped' };

for (const stage of BOARD_STAGES) {
  const column = boardColumnName(stage);
  test(`${stage} is named by its board column in task_stopped and task_undone`, () => {
    assert.ok(column);
    assert.ok(words('task_stopped', { from: stage }).plain.includes(`in ${column}`));
    assert.ok(words('task_undone', { from: 'held', to: stage, change: 'c1' }).plain.includes(`in ${column}`));
    assert.ok(words('task_undone', { from: 'ready', to: stage, change: 'c1' }).plain.includes(`in ${column}`));
  });
}

test('merged reads as the board column, Merged today', () => {
  assert.ok(words('task_stopped', { from: 'merged' }).plain.includes('in Merged today'));
});

for (const [stage, place] of Object.entries(OFF_BOARD)) {
  test(`${stage} keeps its own words`, () => {
    assert.equal(boardColumnName(stage), null);
    assert.ok(words('task_stopped', { from: stage }).plain.includes(place));
    assert.ok(words('task_undone', { from: 'ready', to: stage, change: 'c1' }).plain.includes(place));
  });
}
