// A bisect result may only name steps that are ways a bisect ends: the server never shows text the runner supplied.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResult } from '../shared/runner-api.ts';
import { BISECT_CODES } from '../shared/words.ts';

const result = (code: string) => ({ outcome: 'done', culprit: null, revert_sha: null, suspects: [], outcomes: [{ code, tech: 'x' }] });

test('each of the 15 bisect codes is accepted as a step code', () => {
  assert.equal(BISECT_CODES.length, 15);
  for (const code of BISECT_CODES) assert.equal(parseResult('bisect', result(code)).ok, true, code);
});

test('a code that is not a way a bisect ends is refused with a problem in words', () => {
  for (const code of ['checks_failed', 'nope', '']) {
    const r = parseResult('bisect', result(code));
    assert.equal(r.ok, false, code);
    if (!r.ok) {
      assert.ok(r.problem.length > 0, code);
      // an empty code is already stopped by the check that every step has a code
      if (code !== '') assert.match(r.problem, /unknown way of ending/, code);
    }
  }
});

test('a later step with an unknown code refuses the whole result', () => {
  const r = parseResult('bisect', { ...result('reverted'), outcomes: [{ code: 'reverted', tech: 'x' }, { code: 'nope', tech: 'y' }] });
  assert.equal(r.ok, false);
});

test('a not_run result and the other field checks are unchanged', () => {
  assert.deepEqual(parseResult('bisect', { outcome: 'not_run', detail: 'no disk' }), { ok: true, value: { outcome: 'not_run', detail: 'no disk' } });
  assert.equal(parseResult('bisect', { outcome: 'not_run' }).ok, false);
  assert.equal(parseResult('bisect', { outcome: 'x' }).ok, false);
  assert.equal(parseResult('bisect', { ...result('reverted'), revert_sha: 'zz' }).ok, false);
  assert.equal(parseResult('bisect', { ...result('reverted'), suspects: [1] }).ok, false);
  assert.equal(parseResult('bisect', { ...result('reverted'), outcomes: [] }).ok, false);
  assert.equal(parseResult('bisect', { ...result('reverted'), outcomes: [{ code: 'reverted' }] }).ok, false);
  assert.equal(parseResult('bisect', { ...result('reverted'), failed: { cmd: 1 } }).ok, false);
});
