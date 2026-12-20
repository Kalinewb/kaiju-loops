import test from 'node:test';
import assert from 'node:assert/strict';
import { isWordCode, words } from '../shared/words.ts';

// The codes the engine writes (shared/flow.ts). The generic checks in server-words.test.ts already hold every code in
// shared/words.ts to the plain-text rules; these say what the new ones read.

test('the engine\'s new codes exist', () => {
  for (const code of ['build_failed', 'merged', 'question_attempts_cap']) assert.ok(isWordCode(code), code);
});

test('a build that made nothing usable reads plainly, and keeps the detail for Advanced', () => {
  const w = words('build_failed', { n: 2, why: 'no new commits' });
  assert.equal(w.tech, 'Attempt 2 build failed: no new commits');
  assert.equal(w.plain, 'Attempt 2 did not produce a usable change, so it counts as a failed try. It goes back to be done again.');
});

test('a merge says what merged (technical) and that it is part of the project (plain), and whether it was reviewed', () => {
  assert.equal(words('merged', { sha: 'cafe1234cafe1234cafe', n: 1, reviewed: true }).tech, 'merged cafe1234cafe on attempt 1');
  assert.equal(words('merged', { n: 1, reviewed: true }).plain, 'Attempt 1 passed its tests and the review, and the change is now part of the project.');
  assert.equal(words('merged', { n: 1, reviewed: false }).plain, 'Attempt 1 passed its tests, and the change is now part of the project.');
});

test('the question after the last try says how many times it tried, and what failed last, in Advanced only', () => {
  const w = words('question_attempts_cap', { n: 3, last: 'npm test' });
  assert.equal(w.tech, 'attempt cap reached after 3 counted attempts; last: npm test');
  assert.equal(w.plain, 'The engineers tried 3 times and did not get it working. Tell them what to try next, or drop the task.');
  assert.ok(!w.plain.includes('npm'));
});
