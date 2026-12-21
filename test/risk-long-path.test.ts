// A planned plain path from a model can be a million characters long. Against a glob with many wildcards the exact
// row-by-row walk would take seconds, so the check answers cautiously: it says "touches" when the path starts like the
// glob does. Ordinary short paths and globs are answered exactly as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessChange, sensitiveHits } from '../shared/risk.ts';

/** Is the entry a hit for an area with this one glob? Fails when the answer takes half a second or more. */
function hits(entry: string, glob: string): boolean {
  const started = performance.now();
  const found = sensitiveHits([entry], [{ name: 'Sign-in', globs: [glob] }]);
  const took = performance.now() - started;
  assert.ok(took < 500, `took ${Math.round(took)} ms`);
  return found.length === 1;
}

const GLOB = 'a' + '*a'.repeat(500) + 'b';

test('a million-character plain path that starts like the glob is a hit, fast', () => {
  assert.equal(hits('a' + 'a'.repeat(1_000_000), GLOB), true);
  assert.equal(hits('a' + 'c'.repeat(1_000_000), GLOB), true);
});

test('a million-character plain path with another start is not a hit, fast', () => {
  assert.equal(hits('b' + 'a'.repeat(1_000_000), GLOB), false);
  assert.equal(hits('docs/' + 'a'.repeat(1_000_000), 'server/' + '*a'.repeat(500) + 'b'), false);
});

test('a long path against a glob with a fixed start folder follows the start', () => {
  const glob = 'server/auth' + '*x'.repeat(500) + 'y';
  assert.equal(hits('server/auth' + 'z'.repeat(1_000_000), glob), true);
  assert.equal(hits('server/other' + 'z'.repeat(1_000_000), glob), false);
});

test('ordinary short paths and globs are answered exactly', () => {
  const cases: [string, string, boolean][] = [
    ['server/auth.ts', 'server/auth*', true],
    ['server/auth.ts', 'server/auth?ts', true],
    ['server/auth.ts', 'server/auth?', false],
    ['docs/readme.md', 'server/auth*', false],
    ['docs/readme.md', '*.md', true],
    ['docs/readme.md', '*.service', false],
    ['a/b/c', 'a*c', true],
    ['a/b/c', 'a*b', false],
    ['abc', 'abc', true],
    ['abcd', 'abc', false],
  ];
  for (const [entry, glob, want] of cases) assert.equal(hits(entry, glob), want, `${entry} on ${glob}`);
});

test('a long path inside the area raises the change to maintained for development', () => {
  const planned = assessChange({
    stage: 'development',
    risk: 'low',
    files: ['server/auth' + 'a'.repeat(1_000_000)],
    areas: [{ name: 'Sign-in', globs: ['server/auth' + '*a'.repeat(500) + 'b'] }],
  });
  assert.equal(planned.effective, 'maintained');
});
