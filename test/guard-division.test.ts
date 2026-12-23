// A `/` after a value divides. Were it read as the start of a pattern, a test switched off between two divisions would
// be hidden from the guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGuard } from '../shared/guard.ts';

const rules = (line: string) => checkGuard({
  changes: [{ status: 'M', path: 'test/a.test.ts', addedLines: [line], removedLines: [] }],
  uncommitted: false,
  task: {},
  config: { protectedGlobs: [], ownerOnlyGlobs: [], testGlobs: ['test/*'] },
}).map((b) => b.rule);

const BETWEEN: Record<string, string[]> = {
  'a name': [
    "const half = total / 2; test.only('x', f); const r = half / 3;",
    "const half = total / 2; test.skip('x', f); const r = half / 3;",
  ],
  'a number': [
    "const half = 100 / 2; test.only('x', f); const r = half / 3;",
    "const half = 100 / 2; test.skip('x', f); const r = half / 3;",
  ],
  'a `)`': [
    "const half = (a + b) / 2; test.only('x', f); const r = half / 3;",
    "const half = sum(a, b) / 2; test.skip('x', f); const r = half / 3;",
  ],
  'a `]`': [
    "const half = sizes[0] / 2; test.only('x', f); const r = half / 3;",
    "const half = sizes[0] / 2; test.skip('x', f); const r = half / 3;",
  ],
};

for (const [value, lines] of Object.entries(BETWEEN)) {
  test(`a switch between two divisions is refused when the value before the first ends in ${value}`, () => {
    for (const line of lines) assert.deepEqual(rules(line), ['test_switched_off'], line);
  });
}

test('the words of a switch inside a real pattern do not count', () => {
  for (const line of [
    'assert.match(s, /test\\.only\\(/);',
    'assert.match(s, /test\\.skip\\(/);',
    // With no backslash before the dot, these words would count were the pattern read as code.
    'assert.match(s, /test.only/);',
    'assert.match(s, /it.skip/);',
    'const p = /test.only/;',
    'return /it.skip/;',
  ]) {
    assert.deepEqual(rules(line), [], line);
  }
});
