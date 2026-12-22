import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scheduleDue, DEFAULT_EVERY_MINUTES, DEFAULT_EVERY_N_MERGES, QUEUE_LOW, IDEAS_LOW, MIN_GAP_MS } from '../shared/schedule.ts';
import type { ScheduleFacts } from '../shared/schedule.ts';
import type { Runs } from '../shared/presets.ts';

const MIN = 60_000;
const NOW = 100 * 24 * 60 * MIN;
const facts = (o: Partial<ScheduleFacts> = {}): ScheduleFacts => ({ now: NOW, lastRunAt: null, changesSince: 0, mergesSince: 0, readyTasks: 0, openIdeas: 0, ...o });
const due = (runs: Runs, runs_arg: number | null, o: Partial<ScheduleFacts> = {}) => scheduleDue({ runs, runs_arg }, facts(o));

test('constants', () => {
  assert.deepEqual([DEFAULT_EVERY_MINUTES, DEFAULT_EVERY_N_MERGES, QUEUE_LOW, IDEAS_LOW, MIN_GAP_MS], [10, 5, 3, 3, 10 * MIN]);
});

test('every_minutes: one minute short is not due, exactly on time is, never run is', () => {
  assert.equal(due('every_minutes', 15, { lastRunAt: NOW - 14 * MIN }), false);
  assert.equal(due('every_minutes', 15, { lastRunAt: NOW - 15 * MIN }), true);
  assert.equal(due('every_minutes', 15, { lastRunAt: null }), true);
});

test('every_minutes: a missing or too small number means the default', () => {
  for (const arg of [null, 0]) {
    assert.equal(due('every_minutes', arg, { lastRunAt: NOW - 9 * MIN }), false);
    assert.equal(due('every_minutes', arg, { lastRunAt: NOW - 10 * MIN }), true);
  }
});

test('every_n_merges: 4 merges not due, 5 due; default applies without a number', () => {
  assert.equal(due('every_n_merges', 5, { mergesSince: 4 }), false);
  assert.equal(due('every_n_merges', 5, { mergesSince: 5 }), true);
  assert.equal(due('every_n_merges', null, { mergesSince: 4 }), false);
  assert.equal(due('every_n_merges', 0, { mergesSince: 5 }), true);
});

test('every_change: zero changes not due, one is', () => {
  assert.equal(due('every_change', null, { changesSince: 0 }), false);
  assert.equal(due('every_change', null, { changesSince: 1 }), true);
});

test('daily: 23 h 59 min not due, 24 h due, never run due', () => {
  assert.equal(due('daily', null, { lastRunAt: NOW - (24 * 60 - 1) * MIN }), false);
  assert.equal(due('daily', null, { lastRunAt: NOW - 24 * 60 * MIN }), true);
  assert.equal(due('daily', null, { lastRunAt: null }), true);
});

test('queue_low: 2 ready tasks and no recent run is due; 3, or a recent run, is not', () => {
  const old = NOW - MIN_GAP_MS;
  assert.equal(due('queue_low', null, { readyTasks: 2, lastRunAt: old }), true);
  assert.equal(due('queue_low', null, { readyTasks: 2, lastRunAt: null }), true);
  assert.equal(due('queue_low', null, { readyTasks: 3, lastRunAt: old }), false);
  assert.equal(due('queue_low', null, { readyTasks: 2, lastRunAt: old + 1 }), false);
});

test('ideas_low: the same with open ideas', () => {
  const old = NOW - MIN_GAP_MS;
  assert.equal(due('ideas_low', null, { openIdeas: 2, lastRunAt: old }), true);
  assert.equal(due('ideas_low', null, { openIdeas: 2, lastRunAt: null }), true);
  assert.equal(due('ideas_low', null, { openIdeas: 3, lastRunAt: old }), false);
  assert.equal(due('ideas_low', null, { openIdeas: 2, lastRunAt: old + 1 }), false);
});

test("'always' and 'on_ask' are never due", () => {
  const all = facts({ changesSince: 9, mergesSince: 9, readyTasks: 0, openIdeas: 0 });
  assert.equal(scheduleDue({ runs: 'always', runs_arg: null }, all), false);
  assert.equal(scheduleDue({ runs: 'on_ask', runs_arg: null }, all), false);
});

test('an unknown way of running is not due', () => {
  assert.equal(due('sometimes' as Runs, 1, { changesSince: 9, mergesSince: 9 }), false);
});
