// The owner's question for a task that used up its tries must read true for every reason the split step gives.
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';

const REASONS = ['split_declined', 'split_unreadable', 'split_count', 'split_overlap', 'split_failed'];
const LAST = 'Tell them what to try next, or drop the task.';

test('the question holds each reason\'s own sentence and never says the product manager could not cut it up', () => {
  for (const code of REASONS) {
    const reason = words(code, { detail: 'disk is full', n: 3 }).plain;
    assert.ok(reason.trim() !== '', `${code} has a plain text`);
    const w = words('question_cannot_split', { n: 3, reason, last: 'tests failed in src/a.ts', detail: 'disk is full' });
    assert.ok(w.plain.includes(reason), `${code}: the reason's sentence is in the question`);
    assert.ok(!w.plain.includes('could not cut it into smaller parts'), `${code}: no contradicting opening`);
    assert.ok(w.plain.includes('splitting it into smaller parts did not work either'), `${code}: neutral opening`);
    assert.ok(w.plain.endsWith(LAST), `${code}: ends with the next step`);
    assert.ok(w.plain.includes('3 times'), `${code}: the count`);
    assert.ok(!w.plain.includes('src/a.ts') && !w.plain.includes('disk is full'), `${code}: no raw detail`);
    assert.ok(!w.plain.includes(w.tech) && !w.plain.includes('attempt cap'), `${code}: no technical text`);
  }
});

test('it still reads well with no reason and with no count', () => {
  const none = words('question_cannot_split', { n: 3 }).plain;
  assert.equal(none, `The engineers tried 3 times and did not get it working, and splitting it into smaller parts did not work either. ${LAST}`);
  const noN = words('question_cannot_split', { reason: words('split_declined').plain }).plain;
  assert.ok(noN.startsWith('The engineers tried several times and did not get it working'));
  assert.ok(noN.includes(words('split_declined').plain) && noN.endsWith(LAST));
  assert.ok(!/undefined|NaN|\s{2,}/.test(noN));
});

test('the technical wording keeps the count, the last failure and the detail', () => {
  const t = words('question_cannot_split', { n: 3, last: 'tests failed', detail: 'disk is full' }).tech;
  assert.ok(t.includes('3') && t.includes('tests failed') && t.includes('disk is full'));
});
