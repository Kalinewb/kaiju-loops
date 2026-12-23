import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_NOT_INCLUDED, MAX_PROMISES, MAX_SENTENCE, MIN_PROMISES, MIN_SENTENCE, checkPromises } from '../shared/promises.ts';

/** A plain sentence of exactly `length` characters. */
const long = (length: number) => `A${'z'.repeat(length - 2)}.`;
const some = (n: number, what = 'thing') => Array.from({ length: n }, (_, i) => `You can see ${what} number ${i + 1} in the list.`);
const GOOD = { promises: some(3), not_included: ['You cannot pay for anything in the app.'] };
const ok = (p: { promises: string[]; not_included: string[] }) => assert.deepEqual(checkPromises(p), { ok: true }, JSON.stringify(p));
/** Refused, with a short reason that holds none of the words of `text`. */
function refused(p: { promises: string[]; not_included: string[] }, why: RegExp, text?: string) {
  const res = checkPromises(p);
  assert.ok(!res.ok, JSON.stringify(p));
  assert.match(res.why, why);
  assert.ok(res.why.length < 120, res.why);
  if (text) assert.ok(!res.why.includes(text), res.why);
}
const withFirst = (sentence: string) => ({ promises: [sentence, ...some(2)], not_included: [] });

test('3 to 12 promises and 0 to 8 "not included" lines', () => {
  assert.deepEqual([MIN_PROMISES, MAX_PROMISES, MAX_NOT_INCLUDED, MIN_SENTENCE, MAX_SENTENCE], [3, 12, 8, 20, 160]);
  ok({ promises: some(3), not_included: [] });
  ok({ promises: some(12), not_included: some(8, 'part') });
  refused({ promises: some(2), not_included: [] }, /3 to 12 promises/);
  refused({ promises: some(13), not_included: [] }, /3 to 12 promises/);
  refused({ promises: some(3), not_included: some(9, 'part') }, /0 to 8/);
  refused({ promises: 'none' as unknown as string[], not_included: [] }, /3 to 12 promises/);
  refused({ promises: some(3), not_included: null as unknown as string[] }, /0 to 8/);
});

test('each sentence is one line of 20 to 160 characters with a capital letter and a full stop', () => {
  ok(withFirst(long(20)));
  ok(withFirst(long(160)));
  ok(withFirst('Årsaken til hver endring står ved siden av den.'));
  refused(withFirst(long(19)), /^promise 1: not 20 to 160/);
  refused(withFirst(long(161)), /not 20 to 160/);
  for (const [sentence, why] of [
    ['You can log in with\nyour own password.', /not one line/],
    ['You can log in with\u2028your own password.', /not one line/],
    ['you can log in with your own password.', /capital letter/],
    [' You can log in with your own password.', /capital letter/],
    ['You can log in with your own password', /full stop/],
    ['You can log in with your own password. ', /full stop/],
  ] as const) refused(withFirst(sentence), why, 'password');
  refused(withFirst(12 as unknown as string), /not a text/);
  refused({ promises: some(3), not_included: ['too short.'] }, /^not included 1: /, 'too short');
});

test('a sentence occurs once, in one list and across the two', () => {
  const [a, b, c] = some(3) as [string, string, string];
  refused({ promises: [a, b, a], not_included: [] }, /^promise 3: occurs twice/, a);
  refused({ promises: [a, b, c], not_included: [a.toUpperCase().replace(/\.$/, '.')] }, /^not included 1: occurs twice/);
  refused({ promises: [a, b, a.replace(' ', '  ')], not_included: [] }, /occurs twice/);
});

test('markup, an address, a model name, a command, a flag or a file name is refused, in either list, without repeating it', () => {
  for (const [bad, why] of [
    ['<b>', /markup/], ['a > b', /markup/],
    ['https://zebra.test/x', /address/], ['www.zebra', /address/], ['zebra.com', /address/], ['me@zebra', /address/],
    ['192.168.0.10', /address/], ['localhost', /address/],
    ['settings.json', /plain sentence|address/], ['app.ts', /plain sentence|address/],
    ['npm run build', /plain sentence/], ['git push', /plain sentence/], ['--force', /plain sentence/],
    ['Sonnet 5.6', /plain sentence/], ['GPT-5', /plain sentence/], ['`zebra`', /plain sentence/],
  ] as const) {
    const sentence = `The app keeps ${bad} for you.`;
    refused(withFirst(sentence), why, bad);
    refused({ promises: some(3), not_included: [sentence] }, why, bad);
  }
});

test('plain sentences that only look alike pass', () => {
  for (const sentence of ['You can sort by date, e.g. the newest first.', 'A page opens in 4.5 seconds or less.', 'You can log in with your own password.']) ok(withFirst(sentence));
});
