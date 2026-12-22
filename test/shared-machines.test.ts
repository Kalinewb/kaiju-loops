import test from 'node:test';
import assert from 'node:assert/strict';
import { SLOT_MAX, SLOT_REFUSAL_CODE, isSlotCount } from '../shared/machines.ts';
import { MACHINE_REFUSAL_CODES, words } from '../shared/words.ts';

test('0 and 16 are slot counts', () => {
  assert.equal(SLOT_MAX, 16);
  assert.ok(isSlotCount(0));
  assert.ok(isSlotCount(16));
});

test('-1, 17, 1.5, "2", "" and null are refused', () => {
  for (const v of [-1, 17, 1.5, '2', '', null, undefined, NaN, Infinity]) assert.equal(isSlotCount(v), false, String(v));
});

test('each field refuses in the words of its own code', () => {
  assert.equal(words(SLOT_REFUSAL_CODE.engineer_slots).plain, 'Tasks at once must be a whole number from 0 to 16. Nothing was changed.');
  assert.equal(words(SLOT_REFUSAL_CODE.test_slots).plain, 'Test runs at once must be a whole number from 0 to 16. Nothing was changed.');
  for (const code of Object.values(SLOT_REFUSAL_CODE)) assert.ok((MACHINE_REFUSAL_CODES as readonly string[]).includes(code));
});
