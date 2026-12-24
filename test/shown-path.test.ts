import test from 'node:test';
import assert from 'node:assert/strict';
import { shownPath } from '../shared/shown-path.ts';
import { shownPath as fromGit } from '../runner/git.ts';
import { assessChange } from '../shared/risk.ts';
import { next } from '../shared/flow.ts';
import { words } from '../shared/words.ts';

/** A line break of any kind, or a character that turns the direction of a text. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const char = (code: number) => String.fromCharCode(code);
const hex = (code: number) => `U+${code.toString(16).padStart(4, '0')}`;

test('the characters at the ends of every range are escaped, and the name can be read back', () => {
  for (const code of [0x0000, 0x001f, 0x007f, 0x009f, 0x061c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069]) {
    const name = `a${char(code)}b.ts`;
    const shown = shownPath(name);
    assert.ok(shown.startsWith('"') && shown.endsWith('"'), hex(code));
    assert.doesNotMatch(shown, UNSAFE, hex(code));
    assert.equal(JSON.parse(shown), name, hex(code));
  }
  const several = `\u202ea\u202e\u2028\n.ts`;
  assert.equal(shownPath(several), '"\\u202ea\\u202e\\u2028\\n.ts"');
});

test('every other name stays as it is', () => {
  for (const code of [0x0020, 0x007e, 0x00a0, 0x200d, 0x202f, 0x2065, 0x206a]) {
    const name = `a${char(code)}b.ts`;
    assert.equal(shownPath(name), name, hex(code));
  }
  for (const name of ['src/a.ts', 'my file.ts', 'say "hi".ts', 'a\\b.ts', 'café/über.ts', 'документ/文件.ts', 'party 🎉 👩‍💻.ts']) {
    assert.equal(shownPath(name), name);
  }
});

const AREAS = [{ name: 'Deploying', globs: ['deploy/*'] }];
const assess = (file: string) => assessChange({ stage: 'development', risk: 'high', files: [file], areas: AREAS });

/** The technical and plain text of the reason recorded for a merge that clashed. */
function conflict(files: string[]) {
  const t = next({ id: 'N-1', stage: 'merging', attemptsCount: 0, solo: false }, { id: 'a1', n: 1 },
    { type: 'merge_done', result: { outcome: 'conflict', files, base: 'origin/main' } }, { projectStage: 'development', maxAttempts: 3 });
  const fail = t!.attemptEnd!.fail!;
  return words(fail.code, fail.params);
}

test('the reason for extra care keeps a name with a line break on one line, and the file list exact', () => {
  const name = 'deploy/ship\nall is well.sh';
  const { reason, hits } = assess(name);
  assert.doesNotMatch(reason.tech, UNSAFE);
  assert.ok(reason.tech.includes('"deploy/ship\\nall is well.sh"'), reason.tech);
  assert.equal(reason.plain, assess('deploy/ship.sh').reason.plain);
  assert.deepEqual(hits[0]!.files, [name]);
});

test('the reason for a clash keeps a name with a line break on one line', () => {
  const { tech, plain } = conflict(['src/a\u2028b.ts', 'src/c.ts']);
  assert.doesNotMatch(tech, UNSAFE);
  assert.ok(tech.includes('"src/a\\u2028b.ts", src/c.ts'), tech);
  assert.equal(plain, conflict(['a.ts']).plain);
});

test('with ordinary names both reasons read as before', () => {
  assert.equal(assess('deploy/my ship.sh').reason.tech.endsWith('"Deploying" (deploy/*): deploy/my ship.sh'), true);
  assert.equal(conflict(['a.ts', 'b.ts']).tech, 'Attempt 1 merge conflict in a.ts, b.ts against origin/main');
});

test('the runner passes on the same function', () => {
  assert.equal(fromGit, shownPath);
});
