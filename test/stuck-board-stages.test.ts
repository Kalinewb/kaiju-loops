// Pins the contract between three hand-written lists: the stuck detector's stages (shared/stuck.ts), the flow's running
// stages (shared/flow.ts) and the Now board's working columns (shared/board.ts). Adding a stage to the flow, or a working
// column to the board, must force a decision about what the stuck detector does with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { STOPPABLE } from '../shared/flow.ts';
import type { Stage } from '../shared/flow.ts';
import { boardColumns } from '../shared/board.ts';
import type { BoardCard, ColumnKey } from '../shared/board.ts';
import { STUCK_STAGES } from '../shared/stuck.ts';

// Typecheck fails here when the flow gains or loses a stage.
const ALL: Record<Stage, true> = {
  triage: true, ready: true, building: true, tests: true, review: true, merging: true, merged: true, held: true, dropped: true,
};
const STAGES = Object.keys(ALL) as Stage[];
const WORKING: readonly ColumnKey[] = ['building', 'tests', 'review'];
const START_OF_DAY = 1_000_000;

const card = (stage: Stage): BoardCard => ({
  id: `T-${stage}`, stage, priority: 'medium', title: stage, projectName: 'p',
  status: { code: 'x', tech: 'x', plain: 'x' } as BoardCard['status'],
  ...(stage === 'merged' ? { mergedAt: START_OF_DAY } : {}),
});

test('a card is in a working column exactly when its stage is one the stuck detector watches', () => {
  const stuck: readonly string[] = STUCK_STAGES;
  for (const stage of STAGES) {
    const columns = boardColumns([card(stage)], START_OF_DAY);
    const inWorking = columns.some((c) => WORKING.includes(c.key) && c.cards.length > 0);
    assert.equal(inWorking, stuck.includes(stage), `stage "${stage}": working column ${inWorking}, watched by stuck detector ${stuck.includes(stage)}`);
  }
});

test('the board has exactly the working columns this test knows about', () => {
  const keys = boardColumns([], START_OF_DAY).map((c) => c.key);
  assert.deepEqual(keys.filter((k) => !['ready', 'merged'].includes(k)), [...WORKING]);
});

test('the stuck detector watches the stoppable stages except ready, in the same order', () => {
  assert.deepEqual([...STUCK_STAGES], STOPPABLE.filter((s) => s !== 'ready'));
});
