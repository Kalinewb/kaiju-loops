// The one place that says what has become of a setup job (server/engine/setup-outcome.ts). The codes here are made up from
// the word list, so that each answer can only come from the code it was given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupOutcome } from '../server/engine/setup-outcome.ts';
import type { SetupCodes } from '../server/engine/setup-outcome.ts';
import type { JobRow } from '../server/engine/jobs.ts';
import { LIMIT_FALLBACK_MS } from '../server/engine/hold.ts';
import type { RoleJobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams, WordCode } from '../shared/words.ts';

process.env.TZ = 'UTC';

const ENDED = Date.UTC(2026, 0, 5, 10, 0);
const RESET = ENDED + 90 * 60_000; // 11:30
const CODES: SetupCodes = { lost: 'looks_lost', job: 'looks_failed', limit: 'read_limit', machine: 'read_machine', other: 'read_failed' };

const job = (state: string, result: (Partial<RoleJobResult> & { error?: string }) | null = null): JobRow =>
  ({ state, result: result && JSON.stringify(result), ended_at: ENDED }) as JobRow;
const failed = (code: WordCode, params: WordParams = {}) => {
  const { tech, plain } = words(code, params);
  return { at: 'failed', failure: { code, tech, plain } };
};
const of = (j: JobRow) => setupOutcome(j, CODES);

test('a job that has not ended is queued or leased', () => {
  assert.deepEqual(of(job('queued')), { at: 'queued' });
  assert.deepEqual(of(job('leased')), { at: 'leased' });
});

test('a lost job and a failed job have their own codes, and a failed one says its error', () => {
  assert.deepEqual(of(job('lost')), failed('looks_lost'));
  const got = of(job('failed', { error: 'spawn broke' }));
  assert.deepEqual(got, failed('looks_failed', { detail: 'spawn broke' }));
  assert.match(got.at === 'failed' ? got.failure.tech : '', /spawn broke/);
});

test('a usage limit says when it ends and which window it is', () => {
  const limit = (resets_at?: number, window = 'five_hour') => of(job('done', { outcome: 'limit', limit: { window, resets_at, tech: 'limit' } }));
  assert.deepEqual(limit(RESET), failed('read_limit', { window: 'five_hour', until: '11:30' }));
  assert.notDeepEqual(limit(RESET), limit(RESET, 'weekly'));
  const fallback = new Date(ENDED + LIMIT_FALLBACK_MS).toISOString().slice(11, 16);
  assert.deepEqual(limit(), failed('read_limit', { window: 'five_hour', until: fallback }));
  // A reset time that had passed when the job ended counts as none given.
  assert.deepEqual(limit(ENDED - 60_000), limit());
  assert.deepEqual(of(job('done', { outcome: 'limit' })), failed('read_limit', { until: fallback }));
});

test('a job the machine stopped and any other failure have their own codes', () => {
  assert.deepEqual(of(job('done', { outcome: 'env_failed', detail: 'no program' })), failed('read_machine', { detail: 'no program' }));
  assert.deepEqual(of(job('done', { outcome: 'error', detail: 'bad turn' })), failed('read_failed', { detail: 'bad turn' }));
});

test('the detail is cut at 500 characters', () => {
  const got = of(job('failed', { error: `${'x'.repeat(500)}TAIL` }));
  assert.deepEqual(got, failed('looks_failed', { detail: 'x'.repeat(500) }));
  assert.doesNotMatch(got.at === 'failed' ? got.failure.tech : '', /TAIL/);
});

test('a job with no stored result is a failure with no detail', () => {
  assert.deepEqual(of(job('failed')), failed('looks_failed'));
  assert.deepEqual(of(job('done')), failed('read_failed'));
});

test('an ok result hands back the answer as it is', () => {
  const answer = { anything: ['at', 'all'], nothing: null };
  assert.deepEqual(of(job('done', { outcome: 'ok', answer })), { at: 'answered', answer });
});
