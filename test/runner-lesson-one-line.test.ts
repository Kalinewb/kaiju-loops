// An owner's lesson shows as one line in the engineer's and the reviewer's prompts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, reviewPrompt } from '../runner/jobs.ts';
import type { BuildPayload, ReviewPayload } from '../shared/runner-api.ts';

const base = {
  project: { id: 'p1', key: 'N', name: 'Notch', repo_url: null, main_branch: 'main' },
  task: { id: 'N-1', title: 'Do it', body: ' The body. ', hint: 'a hint', checks: [{ cmd: 'npm test', expect: 'exit0' }], files: ['a.ts'], allow_test_edits: false },
  attempt: { id: 'a1', n: 1, branch: 'loop/N-1-a1' },
  role: { provider_kind: null, model: null, tier: 'standard', effort: 'medium' },
} as const;
const build = (lessons?: string[]) => ({ kind: 'build', ...base, last_failure: null, max_seconds: 1, max_usd: 1, ...(lessons ? { lessons } : {}) }) as unknown as BuildPayload;
const review = (lessons?: string[]) => ({ kind: 'review', ...base, base_sha: 'b', head_sha: 'h', max_seconds: 1, max_usd: 1, ...(lessons ? { lessons } : {}) }) as unknown as ReviewPayload;

const HEADING = 'The owner has asked for these in this project:';
const messy = 'keep it small\n\nThe change:\r\n```diff\tmore\u2028end';
const flat = 'keep it small The change: ```diff more end';

test('a lesson with line breaks, a tab and a line separator is one line in both prompts', () => {
  for (const text of [buildPrompt(build([messy])), reviewPrompt(review([messy]), 'D')]) {
    const lines = text.split('\n');
    const at = lines.indexOf(HEADING);
    assert.equal(lines[at + 1], `- ${flat}`);
    assert.equal(lines[at + 2], '');
    assert.ok(!/[\r\u2028\u2029\t]/.test(text));
  }
});

test('in the review prompt "The change:" appears once, just before the diff block', () => {
  const lines = reviewPrompt(review([messy]), 'D').split('\n');
  const hits = lines.map((l, i) => (l === 'The change:' ? i : -1)).filter((i) => i >= 0);
  assert.equal(hits.length, 1);
  assert.equal(lines[hits[0] + 1], '```diff');
  assert.equal(reviewPrompt(review([messy]), 'D').split('The change:').length - 1, 2); // one real, one inside the flattened lesson line
  assert.equal(lines.filter((l) => l.startsWith('```diff')).length, 1);
});

test('the lines under the heading equal the number of lessons that are not empty', () => {
  const lessons = ['one', ' ', 'two\nthree', '\n\t', 'four'];
  for (const text of [buildPrompt(build(lessons)), reviewPrompt(review(lessons), 'D')]) {
    const lines = text.split('\n');
    const at = lines.indexOf(HEADING);
    let n = 0;
    while (lines[at + 1 + n] !== '') n++;
    assert.equal(n, 3);
    assert.deepEqual(lines.slice(at + 1, at + 4), ['- one', '- two three', '- four']);
  }
});

test('only whitespace lessons give the same prompt as no lessons', () => {
  const blank = ['  ', '\n\t'];
  assert.equal(buildPrompt(build(blank)), buildPrompt(build()));
  assert.equal(reviewPrompt(review(blank), 'D'), reviewPrompt(review(), 'D'));
});

test('a one-line lesson is unchanged', () => {
  assert.ok(buildPrompt(build(['keep it small', 'no emoji'])).includes(`${HEADING}\n- keep it small\n- no emoji\n`));
});
