// Each way a bisect ends has a code in shared/words.ts, and runner/bisect.ts reads its texts from there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bisectAndRevert } from '../runner/bisect.ts';
import type { BisectCode } from '../runner/bisect.ts';
import { BISECT_CODES, isWordCode, words } from '../shared/words.ts';

const SENTENCES: Record<BisectCode, string> = {
  no_green: 'There is no earlier point where all tests passed, so the change that broke them cannot be found automatically. Nothing was taken back out.',
  moved_by_hand: 'The main line was changed outside the team since the tests last passed, so the change that broke them cannot be found safely. Nothing was taken back out.',
  flaky: 'The tests failed and then passed on the same work, so they are not reliable. No task is blamed and nothing was taken back out.',
  could_not_run: 'The tests could not be run, so no task is blamed and nothing was taken back out.',
  outside_code: 'The tests now fail even on work that passed before, so the cause is outside the project\'s code, such as a tool or the computer. Nothing was taken back out.',
  several_suspects: 'More than one task could have broken the tests, so none was taken back out by guesswork.',
  not_a_task: 'The tests broke with a change to the main line that no task made. Nothing was taken back out.',
  culprit_found: 'Found the task whose change broke the tests.',
  reverted: 'The change that broke the tests was taken back out of the main line. Its task needs to be done again.',
  revert_conflict: 'The change that broke the tests could not be taken back out cleanly, because later work builds on it. The main line was left as it is and needs a repair.',
  already_gone: 'The change that broke the tests is no longer on the main line, so there was nothing to take back out.',
  main_rewritten: 'The main line was rewritten while the tests were being checked, so nothing was taken back out.',
  push_failed: 'The change that broke the tests could not be taken back out, because the main line did not accept the update. It is still there.',
  revert_unknown: 'The connection was lost while the change that broke the tests was being taken back out, so VibMngr does not know yet whether that worked. It looks again.',
  error: 'Something on the computer went wrong while looking for the change that broke the tests. Nothing was taken back out.',
};
const CODES = Object.keys(SENTENCES) as BisectCode[];

test('every way a bisect ends is a word code and is listed', () => {
  assert.equal(CODES.length, 15);
  for (const c of CODES) {
    assert.ok(isWordCode(c), c);
    assert.ok((BISECT_CODES as readonly string[]).includes(c), c);
  }
  assert.equal(BISECT_CODES.length, CODES.length);
});

test('each plain text is the sentence the runner used to hold', () => {
  for (const c of CODES) assert.equal(words(c).plain, SENTENCES[c], c);
});

test('the technical text is the detail, or the code name without one', () => {
  for (const c of CODES) {
    assert.equal(words(c, { detail: 'x' }).tech, 'x');
    assert.equal(words(c).tech, c);
  }
});

test('no plain text holds a sha, a task id or a command', () => {
  for (const c of CODES) {
    const p = words(c, { detail: 'V-12 abc1234 git revert' }).plain;
    assert.doesNotMatch(p, /\b[0-9a-f]{7,40}\b/, c);
    assert.doesNotMatch(p, /\b[A-Z]+-\d+\b/, c);
    assert.doesNotMatch(p, /\b(git|npm|node|sh)\b|--/, c);
  }
});

test('a bisect that ends for want of a green commit reports the words of its code', async () => {
  const r = await bisectAndRevert({
    repo: '/nonexistent', mainBranch: 'main', green: null, red: 'abc', merged: [],
    suite: async () => ({ outcome: 'passed' }),
  });
  const o = r.outcomes.at(-1)!;
  assert.equal(o.code, 'no_green');
  assert.equal(o.plain, words('no_green').plain);
  assert.equal(o.tech, 'no green commit on record: nothing to bisect');
});
