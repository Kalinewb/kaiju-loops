// A planned file list comes from a model, so it can hold anything. However long an entry is, the sensitive-area check
// answers quickly and never throws; when it cannot tell, it says "touches". Ordinary globs are answered exactly.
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

/** `start`, then as many '*a' as fit, then `end`, exactly `length` characters. */
function sized(length: number, start: string, end: string): string {
  const room = length - start.length - end.length;
  return start + (room % 2 ? 'a' : '') + '*a'.repeat(Math.floor(room / 2)) + end;
}

test('a very long planned glob that reaches the area is a hit, and does not throw', () => {
  const entry = 'server/auth' + '*a'.repeat(100_000);
  assert.equal(hits(entry, 'server/auth*'), true);
  const planned = assessChange({ stage: 'development', risk: 'low', files: [entry], areas: [{ name: 'Sign-in', globs: ['server/auth*'] }] });
  assert.equal(planned.effective, 'maintained');
  // This one does not match the area as plain text, so only comparing the two globs can answer it.
  assert.equal(hits('server/' + '*a'.repeat(100_000), 'server/auth*'), true);
});

test('a very long planned glob with another fixed start is not a hit', () => {
  assert.equal(hits('docs/' + 'x*'.repeat(100_000), 'server/auth*'), false);
});

test('a medium-length glob of many wildcards is answered exactly, without trying every combination', () => {
  const area = 'x' + '*a'.repeat(30) + '*b';
  assert.equal(hits('x' + '*a'.repeat(500), area), false);
  assert.equal(hits('x' + '*a'.repeat(500) + '*', area), true);
  // The same with a plain path, which is compared with the area by the other matcher.
  assert.equal(hits('x' + 'a'.repeat(1000), area), false);
  assert.equal(hits('x' + 'a'.repeat(1000) + 'b', area), true);
});

test('up to 1024 characters the answer is exact; a longer entry counts as a hit when its start allows it', () => {
  // No path ends in both ".md" and ".service", so the exact answer is no. Over the limit, the cautious answer is yes.
  for (const [length, want] of [[1023, false], [1024, false], [1025, true]] as const) {
    const entry = sized(length, 'docs/', '.md');
    assert.equal(entry.length, length);
    assert.equal(hits(entry, '*.service'), want, `${length} characters`);
  }
  for (const length of [1023, 1024, 1025]) {
    assert.equal(hits(sized(length, 'docs/', '.service'), '*.service'), true, `${length} characters, a real overlap`);
    assert.equal(hits(sized(length, 'docs/', '.md'), 'server/auth*'), false, `${length} characters, another start`);
  }
});

test('two globs at the limit are still compared exactly', () => {
  const area = sized(1024, '*', '.service');
  assert.equal(hits(sized(1024, 'docs/', '.md'), area), false);
  assert.equal(hits(sized(1024, 'docs/', '.service'), area), true);
});

test('a very long area glob is safe too', () => {
  const area = 'server/auth' + '*a'.repeat(100_000);
  assert.equal(hits('server/*.ts', area), true, 'over the limit, so cautious');
  assert.equal(hits('web/*.ts', area), false);
  assert.equal(hits('server/auth.ts', area), false, 'a plain path is still compared exactly');
  assert.equal(hits('server', area), true, 'the folder it lies in');
  assert.equal(hits('server/auth' + 'a'.repeat(200_000), area), true);
  assert.equal(hits('web/' + 'a'.repeat(200_000), area), false);
});

test('a very long plain path is compared exactly with an ordinary area', () => {
  const path = 'docs/' + 'a'.repeat(200_000);
  assert.equal(hits(`${path}.md`, '*.service'), false);
  assert.equal(hits(`${path}.service`, '*.service'), true);
  assert.equal(hits(path, path), true);
  assert.equal(hits(`${path}b`, path), false);
  assert.equal(hits('server' + '/'.repeat(200_000), 'server/auth*'), true);
  assert.equal(hits('server' + '/'.repeat(200_000) + 'x', 'server/auth*'), false);
});

test('short pairs give the same answers as before', () => {
  const cases: [string, string, boolean][] = [
    ['server/auth.md', 'server/auth*', true],
    ['*.md', 'server/auth*', true],
    ['docs/*.md', 'server/auth*', false],
    ['server/?uth*', 'server/auth*', true],
    ['web/*', 'server/auth*', false],
    ['a/b/c', 'a*c', true],
    ['a/b/c', 'a*b', false],
    ['abab', '*ab', true],
    ['aab', 'a*?b', true],
    ['ab', 'a?*b', false],
    ['ab', 'ab**', true],
    ['a\nb', 'a?b', true],
    ['a+b', 'a.b', false],
    ['', '*', true],
    ['', '?', false],
  ];
  for (const [entry, glob, want] of cases) assert.equal(hits(entry, glob), want, `${JSON.stringify(entry)} on ${glob}`);
});
