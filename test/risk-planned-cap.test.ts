// A planned file list of any size gets a quick answer: over the limits the check does not compare entry by entry,
// it says every area with a glob is touched (a doubt means more care, never less).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PLANNED_CHARS, MAX_PLANNED_FILES, assessChange, sensitiveHits } from '../shared/risk.ts';

const areas = [
  { name: 'Sign-in', globs: ['server/auth/*'] },
  { name: 'Money', globs: ['server/billing.ts', 'server/pay/*'] },
  { name: 'Empty', globs: [] as string[] },
];
const small = (n: number) => Array.from({ length: n }, (_, i) => `docs/f${i}.md`);

test('a list of exactly the limit is judged entry by entry', () => {
  assert.equal(MAX_PLANNED_FILES, 5000);
  assert.deepEqual(sensitiveHits(small(MAX_PLANNED_FILES), areas), []);
  const files = small(MAX_PLANNED_FILES);
  files[4000] = 'server/auth/login.ts';
  assert.deepEqual(sensitiveHits(files, areas), [{ name: 'Sign-in', globs: ['server/auth/*'], files: ['server/auth/login.ts'] }]);
});

test('one entry over the limit gives a cautious hit for every area with a glob, quickly', () => {
  const files = small(MAX_PLANNED_FILES + 1);
  const started = performance.now();
  const found = sensitiveHits(files, areas);
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual(found.map((h) => h.name), ['Sign-in', 'Money']);
  for (const hit of found) assert.deepEqual(hit.files, files.slice(0, 20));
  assert.equal(found[0]!.files.length, 20);
});

test('entries whose lengths add up past the character limit give the same answer; just under does not', () => {
  assert.equal(MAX_PLANNED_CHARS, 1_000_000);
  const make = (total: number) => {
    const part = Math.floor(total / 3);
    return ['a/' + 'x'.repeat(part - 2), 'b/' + 'x'.repeat(part - 2), 'c/' + 'x'.repeat(total - 2 * part - 2)];
  };
  const over = make(MAX_PLANNED_CHARS + 1);
  assert.equal(over.reduce((n, f) => n + f.length, 0), MAX_PLANNED_CHARS + 1);
  const cautious = sensitiveHits(over, areas);
  assert.deepEqual(cautious.map((h) => h.name), ['Sign-in', 'Money']);
  assert.deepEqual(cautious[0]!.files, over);
  const under = make(MAX_PLANNED_CHARS);
  assert.equal(under.reduce((n, f) => n + f.length, 0), MAX_PLANNED_CHARS);
  assert.deepEqual(sensitiveHits(under, areas), []);
});

test('an area with no globs is never hit', () => {
  assert.deepEqual(sensitiveHits(small(MAX_PLANNED_FILES + 1), [{ name: 'Empty', globs: [] }]), []);
});

test('assessChange on an oversized list raises the stage one column', () => {
  const a = assessChange({ stage: 'development', risk: 'low', files: small(MAX_PLANNED_FILES + 1), areas });
  assert.equal(a.effective, 'maintained');
  assert.equal(a.raised, true);
  assert.equal(a.hits.length, 2);
});
