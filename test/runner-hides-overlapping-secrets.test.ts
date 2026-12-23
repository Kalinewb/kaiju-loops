// Secrets that overlap (one begins another, or one repeats itself) are hidden whole, in whatever order they are given and
// wherever the text is split into pieces; and the Claude Code adapter hides them before it cuts the error output. The
// keys are made up: capital letters and digits that the text around them does not use.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '../runner/adapters/claude-code.ts';
import { makeLogHider, redact, redactDeep } from '../runner/process.ts';

const bothOrders = (keys: string[]): string[][] => [keys, [...keys].reverse()];

/** What the hider sends for these pieces, the flush included. */
function through(keys: string[], pieces: string[]): string {
  const hider = makeLogHider(keys);
  return pieces.map((p) => hider.push(p)).join('') + hider.flush();
}

/** Every way to cut a text into two pieces, and the text one character at a time. */
const splits = (text: string): string[][] =>
  [...Array.from({ length: text.length + 1 }, (_, at) => [text.slice(0, at), text.slice(at)]), [...text]];

const SHORT = 'QXJK';
const LONG = `${SHORT}VWZM`;
const REPEATS = 'QXJQXJ';

test('a key that begins with another key is hidden whole, in both orders, split at every position', () => {
  for (const keys of bothOrders([SHORT, LONG])) {
    assert.equal(through(keys, [SHORT, LONG.slice(SHORT.length)]), '***', 'the longer key arriving in two halves');
    for (const pieces of splits(`before ${LONG} after`)) assert.equal(through(keys, pieces), 'before *** after', pieces.join('|'));
    for (const pieces of splits(`before ${SHORT} after`)) assert.equal(through(keys, pieces), 'before *** after', pieces.join('|'));
  }
});

test('a key that repeats itself is hidden whole where it overlaps itself, split at every position', () => {
  for (const keys of bothOrders([REPEATS, LONG])) {
    for (const found of [REPEATS, `${REPEATS}QXJ`, `${REPEATS}QXJQXJ`]) {
      for (const pieces of splits(`before ${found} after`)) assert.equal(through(keys, pieces), 'before *** after', pieces.join('|'));
    }
  }
});

test('a key that begins inside another is hidden with it, and keys that only stand next to each other stay two', () => {
  const keys = ['QXJKVWZM', 'VWZM2468'];
  for (const order of bothOrders(keys)) {
    for (const pieces of splits('a QXJKVWZM2468 b')) assert.equal(through(order, pieces), 'a *** b', pieces.join('|'));
    for (const pieces of splits(`a ${keys[0]}${keys[1]} b`)) assert.equal(through(order, pieces), 'a ****** b', pieces.join('|'));
  }
});

test('a chain of overlaps is one mark, sent without waiting for it to end', () => {
  const hider = makeLogHider(['QQQQ']);
  assert.equal(hider.push('a QQQQQ'), 'a ***');
  for (let i = 0; i < 20; i++) assert.equal(hider.push('Q'), '');
  assert.equal(hider.push(' b'), ' b');
  assert.equal(hider.flush(), '');
});

test('redact and redactDeep give the same answer whatever the order of the keys', () => {
  const value = { said: `a ${LONG} b ${REPEATS}QXJ c ${SHORT}`, list: [LONG, 3, null, { deep: `${SHORT}${LONG}` }] };
  const hidden = { said: 'a *** b *** c ***', list: ['***', 3, null, { deep: '******' }] };
  for (const keys of bothOrders([SHORT, LONG, REPEATS])) {
    assert.deepEqual(redactDeep(value, keys), hidden);
    assert.equal(redact(value.said, keys), hidden.said);
  }
});

/** The answer worked out character by character: one '***' for each run of characters that occurrences hold together. */
function expected(text: string, keys: string[]): string {
  const inKey = new Set<number>(), joined = new Set<number>();
  for (let at = 0; at < text.length; at++) {
    for (const key of keys.filter((k) => text.startsWith(k, at))) {
      for (let i = at; i < at + key.length; i++) { inKey.add(i); if (i > at) joined.add(i); }
    }
  }
  return [...text].map((c, i) => (!inKey.has(i) ? c : joined.has(i) ? '' : '***')).join('');
}

test('made-up keys and texts of two letters: every split gives the same answer as the whole text', () => {
  let seed = 1;
  const random = (below: number) => { seed = (seed * 48271) % 2147483647; return seed % below; };
  const word = (length: number) => Array.from({ length }, () => (random(3) ? 'Q' : 'X')).join('');
  for (let round = 0; round < 1500; round++) {
    const keys = Array.from({ length: 1 + random(3) }, () => word(4 + random(4)));
    const text = word(random(24));
    const answer = expected(text, keys);
    const about = `${keys.join(',')} in ${text}`;
    for (const order of bothOrders(keys)) {
      assert.equal(redact(text, order), answer, about);
      for (const pieces of splits(text)) assert.equal(through(order, pieces), answer, `${about} as ${pieces.join('|')}`);
      assert.equal(through(order, [text.slice(0, 5), text.slice(5, 11), text.slice(11)]), answer, about);
    }
  }
});

const KEY = ['Q7K2', 'V9J4', 'X8W3', 'Z6'].join('');
/** Any one character of the key. The words around it use none of them. */
const PIECE = new RegExp(`[${KEY}]`);
const SAID = " You've hit your weekly limit";

/** One run of the adapter against a program that writes these chunks to its error output, one after the other, and fails. */
async function runSaying(t: TestContext, chunks: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'claude-stderr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const script = `const chunks = ${JSON.stringify(chunks)};
    const next = () => { if (chunks.length) process.stderr.write(chunks.shift(), () => setTimeout(next, 50)); };
    process.exitCode = 1; next();`;
  const log: string[] = [];
  const result = await createClaudeCodeAdapter({ graceMs: 200 }).run({
    runId: 'run-1', cwd, system: '', prompt: 'Add the button.', model: 'sonnet', effort: 'high',
    access: { mode: 'write', writable: [cwd], tools: ['read'], network: false }, budget: { maxSeconds: 30 }, env: { MADE_UP_KEY: KEY },
    spawn: (_command, _args, options) => spawn(process.execPath, ['-e', script], options),
    signal: new AbortController().signal, log: (c) => log.push(c),
  });
  return { result, log: log.join('') };
}

test('a key at each place across the 2000-character edge of the error output leaves no piece in the log, result or reason', async (t) => {
  // `outside` characters of the key are before the last 2000 characters, the rest inside them.
  await Promise.all(Array.from({ length: KEY.length + 1 }, async (_, outside) => {
    const filler = 'z'.repeat(2000 - (KEY.length - outside) - SAID.length);
    const { result, log } = await runSaying(t, [`${'y'.repeat(100)}${KEY}${filler}${SAID}`]);
    assert.equal(result.state, 'limit', `${outside} outside`);
    assert.equal(result.limit?.window, 'week');
    assert.ok(result.text.endsWith(SAID.trim()));
    for (const [name, text] of [['log', log], ['result', result.text], ['reason', result.limit!.tech]] as const) {
      assert.doesNotMatch(text.replace(/Claude Code/g, ''), PIECE, `${outside} outside: the ${name}`);
    }
  }));
});

test('a key that arrives in two chunks where the kept start of the error output ends leaves no piece', async (t) => {
  const before = 'y'.repeat(64 * 1024 - 6);
  const { result, log } = await runSaying(t, [`${before}${KEY.slice(0, 6)}`, `${KEY.slice(6)} and more\n`]);
  assert.equal(result.state, 'env_failed');
  assert.ok(result.text.startsWith('yyy'));
  assert.doesNotMatch(result.text, PIECE);
  assert.doesNotMatch(log.replace(/env_failed/g, ''), PIECE);
});

test('a short error output is complete, with what was held back at its end', async (t) => {
  const { result } = await runSaying(t, [`Not signed in ${KEY.slice(0, 5)}`]);
  assert.equal(result.text, `Not signed in ${KEY.slice(0, 5)}`, 'the start of a key that did not go on is ordinary text');
});
