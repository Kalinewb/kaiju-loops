import test from 'node:test';
import assert from 'node:assert/strict';
import { boardColumnName } from '../shared/board.ts';
import { STUCK_STAGES } from '../shared/stuck.ts';
import { words } from '../shared/words.ts';

test('boardColumnName gives the column a stage is shown in', () => {
  assert.equal(boardColumnName('building'), 'Building');
  assert.equal(boardColumnName('merging'), 'Review');
  for (const s of ['triage', 'held', 'nope', '__proto__', 'toString']) assert.equal(boardColumnName(s), null, s);
});

test('the stuck sentence says each stage as the board column does', () => {
  for (const stage of STUCK_STAGES) {
    assert.equal(words('stuck_long_stage', { stage, hours: 5 }).plain, `Stuck: it has been in ${boardColumnName(stage)!.toLowerCase()} for 5 hours.`);
  }
  for (const stage of ['ready', 'nope']) {
    assert.equal(words('stuck_long_stage', { stage, hours: 5 }).plain, 'Stuck: it has been in one stage for 5 hours.');
  }
});
