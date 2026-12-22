// The prompts of the engineer and the reviewer, with and without the owner's lessons.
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

test('buildPrompt without lessons is what it was', () => {
  const expected = ['Task N-1: Do it', '', 'The body.', '', 'A hint from the owner: a hint', '', 'Files this task is expected to touch: a.ts', '', 'The change is done when these commands pass:', '- npm test (exit0)'].join('\n');
  assert.equal(buildPrompt(build()), expected);
  assert.equal(buildPrompt(build([])), expected);
});

test('buildPrompt lists the lessons after the hint and before the files', () => {
  const text = buildPrompt(build(['keep it small', 'no emoji']));
  assert.ok(text.includes('A hint from the owner: a hint\n\nThe owner has asked for these in this project:\n- keep it small\n- no emoji\n\nFiles this task'));
});

test('reviewPrompt without lessons is what it was', () => {
  const expected = ['Task N-1: Do it', '', 'The body.', '', 'The change:', '```diff', 'D', '```'].join('\n');
  assert.equal(reviewPrompt(review(), 'D'), expected);
  assert.equal(reviewPrompt(review([]), 'D'), expected);
});

test('reviewPrompt lists the lessons after the body and before the change', () => {
  assert.equal(reviewPrompt(review(['keep it small']), 'D'),
    ['Task N-1: Do it', '', 'The body.', '', 'The owner has asked for these in this project:', '- keep it small', '', 'The change:', '```diff', 'D', '```'].join('\n'));
});
