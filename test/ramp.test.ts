import test from 'node:test';
import assert from 'node:assert/strict';
import { RAMP_STEP_MIN, rampEngineers } from '../shared/ramp.ts';
import { words } from '../shared/words.ts';

const MIN = 60_000;
const now = Date.UTC(2026, 11, 22, 12);

test('the step is ten minutes', () => assert.equal(RAMP_STEP_MIN, 10));

test('at the start one engineer works and the next comes after one step', () => {
  const r = rampEngineers({ max: 6, since: now, now, full: false });
  assert.equal(r.allowed, 1);
  assert.equal(r.reason.code, 'ramp_growing');
  assert.equal(r.nextAt, now + 10 * MIN);
  assert.deepEqual(r.reason.params, { allowed: 1, max: 6, step: 10 });
});

test('25 minutes in, three may work and the fourth comes at 30 minutes', () => {
  const since = now - 25 * MIN;
  const r = rampEngineers({ max: 6, since, now, full: false });
  assert.equal(r.allowed, 3);
  assert.equal(r.nextAt, since + 30 * MIN);
});

test('after two hours all work and there is no next time', () => {
  const r = rampEngineers({ max: 6, since: now - 120 * MIN, now, full: false });
  assert.equal(r.allowed, 6);
  assert.equal(r.reason.code, 'ramp_full');
  assert.equal(r.nextAt, undefined);
});

test('full speed allows every engineer at once', () => {
  const r = rampEngineers({ max: 6, since: now, now, full: true });
  assert.equal(r.allowed, 6);
  assert.equal(r.reason.code, 'ramp_full');
  assert.equal(r.nextAt, undefined);
});

test('one engineer is already the full count', () => {
  const r = rampEngineers({ max: 1, since: now, now, full: false });
  assert.equal(r.allowed, 1);
  assert.equal(r.reason.code, 'ramp_full');
  assert.equal(r.nextAt, undefined);
});

test('no start time, or one in the future, counts as now', () => {
  assert.equal(rampEngineers({ max: 6, since: null, now, full: false }).allowed, 1);
  assert.equal(rampEngineers({ max: 6, since: now + 60 * MIN, now, full: false }).allowed, 1);
});

test('a step of five minutes halves the wait', () => {
  const r = rampEngineers({ max: 6, since: now - 25 * MIN, now, full: false, stepMin: 5 });
  assert.equal(r.allowed, 6);
  const g = rampEngineers({ max: 6, since: now - 12 * MIN, now, full: false, stepMin: 5 });
  assert.equal(g.allowed, 3);
  assert.equal(g.nextAt, now - 12 * MIN + 15 * MIN);
  assert.equal(g.reason.params.step, 5);
});

test('no engineers at all allows none', () => {
  const r = rampEngineers({ max: 0, since: now, now, full: false });
  assert.equal(r.allowed, 0);
  assert.equal(r.reason.code, 'ramp_full');
  assert.equal(rampEngineers({ max: 0, since: now, now, full: true }).allowed, 0);
});

test('the words for the ramp', () => {
  assert.equal(
    words('ramp_growing', { allowed: 2, max: 6, step: 10, next: '14:20' }).plain,
    'For now 2 of 6 engineers may work. One more is added every 10 minutes; the next at 14:20.',
  );
  assert.equal(words('ramp_growing', { allowed: 2, max: 6, step: 10 }).plain, 'For now 2 of 6 engineers may work. One more is added every 10 minutes.');
  assert.equal(words('ramp_growing', { allowed: 2, max: 6, step: 10, next: '14:20' }).tech, 'ramp: 2/6 engineers, +1 every 10 min (next 14:20)');
  assert.equal(words('ramp_full', { max: 6 }).plain, 'All 6 engineers may work.');
  assert.equal(words('ramp_full', { max: 6 }).tech, 'ramp: full count 6');
  assert.equal(words('ramp_full', { max: 1 }).plain, 'The one engineer may work.');
  assert.equal(words('ramp_full', { max: 0 }).plain, 'This loop has no engineers, so none may work.');
  assert.equal(words('ramp_full', {}).plain, 'All engineers may work.');
});
