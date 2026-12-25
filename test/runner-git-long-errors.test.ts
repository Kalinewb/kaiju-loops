// A very long error output of git is kept from its end only. The line the cut went through is left out, so that no rest of
// a key that stood across the cut reaches the job log or the database.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { GitError, git, gitList } from '../runner/git.ts';
import { tempDir } from './helpers/git.ts';

const KEPT = 256 * 1024;
const LEFT_OUT = "The start of git's output was left out because it was too long.";
const KEY = 'made-up-key-Qz7Wx9Jv3Kp5Rt8Yb2Nd4Hf6';
const scripted = { skip: process.platform === 'win32' && 'the stand-in for git is a script run as a program' };

/** Puts a `git` first on PATH that prints the prepared texts and exits with `code`. */
function standIn(t: TestContext) {
  const dir = tempDir('vibmngr-long-errors-');
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'git'), '#!/bin/sh\nd=$(dirname "$0")\ncat "$d/out"\ncat "$d/err" >&2\nexit "$(cat "$d/code")"\n');
  chmodSync(join(dir, 'git'), 0o755);
  process.env.PATH = `${dir}${delimiter}${path}`;
  return (printed: { out?: string; err?: string; code?: number }) => {
    writeFileSync(join(dir, 'out'), printed.out ?? '');
    writeFileSync(join(dir, 'err'), printed.err ?? '');
    writeFileSync(join(dir, 'code'), String(printed.code ?? 1));
  };
}

/** The GitError of a failing call, and the `err` of the same call with allowFail. */
async function both(o: { maxBytes?: number } = {}) {
  const error = await git(undefined, ['fetch'], o).then(() => assert.fail('git did not fail'), (e: unknown) => e);
  assert.ok(error instanceof GitError);
  const { err } = await git(undefined, ['fetch'], { ...o, allowFail: true });
  return { message: error.message, stderr: error.stderr, err };
}

/** `count` characters of whole lines, each ending in `end`; the first one is made up to the length. */
function filling(count: number, end: string): string {
  const line = `remote: counting objects${end}`;
  const rest = count % line.length;
  return 'x'.repeat(Math.max(0, rest - 1)) + (rest ? end : '') + line.repeat(Math.floor(count / line.length));
}

/** An output whose kept end begins at the character `at` of the key; `after` is what follows the key's line. */
function acrossTheCut(at: number, end: string) {
  const after = filling(KEPT - (KEY.length - at) - end.length, end);
  return { err: `${'earlier line\n'.repeat(100)}fatal: ${KEY}${end}${after}`, after };
}

for (const [name, end] of [['a new line', '\n'], ["a carriage return, as git's progress has", '\r']] as const) {
  test(`a key across the cut leaves no part behind, and the lines after it are all there: ${name}`, scripted, async (t) => {
    const prints = standIn(t);
    for (const at of [0, 1, 8, 20, KEY.length - 5, KEY.length - 4, KEY.length - 1]) {
      const { err, after } = acrossTheCut(at, end);
      assert.ok(err.slice(-KEPT).startsWith(KEY.slice(at) + end), 'the cut is where the test means it to be');
      prints({ err });
      const got = await both();
      for (const text of [got.message, got.stderr, got.err]) assert.ok(!text.includes(KEY.slice(-4)), `part of the key, cut at ${at}`);
      assert.equal(got.stderr, `${LEFT_OUT}\n${after}`);
      assert.equal(got.err, got.stderr);
      assert.equal(got.message, `git fetch failed: ${got.stderr.trim()}`);
    }
  });
}

test('one line longer than the limit, without a line end, gives only the fixed sentence', scripted, async (t) => {
  standIn(t)({ err: `${'x'.repeat(KEPT)}${KEY}` });
  assert.deepEqual(await both(), { message: `git fetch failed: ${LEFT_OUT}`, stderr: LEFT_OUT, err: LEFT_OUT });
});

test("a caller's own limit is treated the same way", scripted, async (t) => {
  standIn(t)({ err: `fatal: ${KEY}\nfatal: the end\n` });
  const got = await both({ maxBytes: 'fatal: the end\n'.length + 8 });
  assert.equal(got.err, `${LEFT_OUT}\nfatal: the end\n`);
});

test('a short error output is unchanged, character for character', scripted, async (t) => {
  const prints = standIn(t);
  for (const err of ['  fatal: first\r\nsecond\rthird\n\n', 'x'.repeat(KEPT - 1)]) {
    prints({ err });
    const got = await both();
    assert.equal(got.stderr, err);
    assert.equal(got.err, err);
    assert.equal(got.message, `git fetch failed: ${err.trim()}`);
  }
});

test('a long normal output comes back as before, and a list that is too long is still refused', scripted, async (t) => {
  const out = `first\0${'name\0'.repeat(KEPT / 4)}`;
  standIn(t)({ out, code: 0 });
  const got = await git(undefined, ['ls-files', '-z']);
  assert.equal(got.raw, out.slice(-KEPT));
  assert.equal(got.err, '');
  await assert.rejects(gitList(process.cwd(), ['ls-files', '-z'], { maxBytes: KEPT }), /there are too many files to list/);
});
