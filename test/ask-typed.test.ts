// What typed text in the Ask box is: a button's words, a question, a question that is not answered, or an idea.
import test from 'node:test';
import assert from 'node:assert/strict';
import { UNKNOWN_QUESTION, classifyTyped, failedLead, mergedLead } from '../shared/ask.ts';

const q = (text: string) => classifyTyped(text);

test('the words of a button, in other capitals and with punctuation at the end, are that answer', () => {
  for (const t of ['Why is it waiting?', 'why is it waiting', '  WHY IS IT WAITING?!  ', 'why is it waiting.']) assert.deepEqual(q(t), { kind: 'question', q: 'waiting' }, t);
  for (const t of ['Merged today', 'merged today?', 'MERGED TODAY.', 'merged   today!']) assert.deepEqual(q(t), { kind: 'question', q: 'merged' }, t);
  for (const t of ['Failed today', 'failed today?', 'FAILED TODAY...']) assert.deepEqual(q(t), { kind: 'question', q: 'failed' }, t);
});

test('a question ends with "?" or starts with "why"; failed, waiting, then merged decide which', () => {
  assert.deepEqual(q('What failed overnight?'), { kind: 'question', q: 'failed' });
  assert.deepEqual(q('Is anything broken?'), { kind: 'question', q: 'failed' });
  assert.deepEqual(q('Why did it fail'), { kind: 'question', q: 'failed' });
  assert.deepEqual(q('Is anything stuck?'), { kind: 'question', q: 'waiting' });
  assert.deepEqual(q('Why is nothing happening'), { kind: 'question', q: 'waiting' });
  assert.deepEqual(q('Has the build stopped?'), { kind: 'question', q: 'waiting' });
  assert.deepEqual(q('What got finished?'), { kind: 'question', q: 'merged' });
  assert.deepEqual(q('Is it done?'), { kind: 'question', q: 'merged' });
  assert.deepEqual(q('What merged?'), { kind: 'question', q: 'merged' });
  assert.deepEqual(q('Why has it failed and is it waiting?'), { kind: 'question', q: 'failed' }, 'failed first');
  assert.deepEqual(q('Is it stuck or merged?'), { kind: 'question', q: 'waiting' }, 'waiting before merged');
});

test('a question starting with "why" about merging is about waiting', () => {
  assert.deepEqual(q('Why has nothing merged?'), { kind: 'question', q: 'waiting' });
  assert.deepEqual(q('why is nothing finished'), { kind: 'question', q: 'waiting' });
});

test('any other question is not guessed at', () => {
  for (const t of ['What does the loop cost?', 'Why is the sky blue', 'WHY', 'Who is working on this?']) assert.deepEqual(q(t), { kind: 'unknown' }, t);
  assert.match(UNKNOWN_QUESTION, /^VibMngr can answer these three questions so far\.$/);
});

test('everything else is an idea, also when it holds the words of a question', () => {
  for (const t of ['Show a message when a login failed', 'When a login failed, show why', 'Add dark mode', 'Make the board show what is stuck', 'Whyte labels for the export'])
    assert.deepEqual(q(t), { kind: 'idea' }, t);
});

test('empty text is nothing', () => {
  assert.deepEqual(q(''), { kind: 'empty' });
  assert.deepEqual(q('   \n '), { kind: 'empty' });
});

test('the leads have both wordings, singular and plural', () => {
  assert.equal(mergedLead(1).plain, '1 task was merged today.');
  assert.equal(mergedLead(4).plain, '4 tasks were merged today.');
  assert.equal(mergedLead(0).plain, 'Nothing has been merged today.');
  assert.equal(failedLead(5, 3, 1).plain, '5 tries failed on 3 tasks today. 1 of them has merged since.');
  assert.equal(failedLead(5, 3, 0).plain, '5 tries failed on 3 tasks today. None of them has merged since.');
  assert.equal(failedLead(5, 3, 3).plain, '5 tries failed on 3 tasks today. All of them have merged since.');
  assert.equal(failedLead(5, 3, 2).plain, '5 tries failed on 3 tasks today. 2 of them have merged since.');
  assert.equal(failedLead(1, 1, 0).plain, '1 try failed on 1 task today. It has not merged since.');
  assert.equal(failedLead(2, 1, 1).plain, '2 tries failed on 1 task today. It has merged since.');
  assert.equal(failedLead(0, 0, 0).plain, 'Nothing has failed today.');
  for (const l of [mergedLead(0), mergedLead(2), failedLead(0, 0, 0), failedLead(5, 3, 1), failedLead(1, 1, 0)]) assert.ok(l.tech && l.plain && l.tech !== l.plain);
  assert.equal(failedLead(5, 3, 1).tech, '5 tries failed · 3 tasks · 1 merged since');
});
