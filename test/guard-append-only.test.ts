import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkGuard, type GuardInput } from '../shared/guard.ts';

const base = (over: Partial<GuardInput> & Pick<GuardInput, 'changes'>): GuardInput => ({
  uncommitted: false,
  task: {},
  ...over,
  config: {
    protectedGlobs: ['docs/*'], ownerOnlyGlobs: ['owner/*'], testGlobs: ['test/*'],
    appendOnlyGlobs: ['cases/*', 'docs/log.md', 'test/cases.sh'], ...over.config,
  },
});
const rules = (input: GuardInput) => checkGuard(input).map((b) => `${b.rule}:${b.path}`);

test('deleting an append-only file no other list covers is blocked, naming the path', () => {
  const blocks = checkGuard(base({ changes: [{ status: 'D', path: 'cases/all.sh' }] }));
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].rule, 'append_only_lost');
  assert.ok(blocks[0].tech.includes('cases/all.sh'));
});

test('a rename (delete plus add) is blocked for the old path only', () => {
  assert.deepEqual(
    rules(base({ changes: [{ status: 'D', path: 'cases/old.sh' }, { status: 'A', path: 'cases/new.sh' }] })),
    ['append_only_lost:cases/old.sh'],
  );
});

test('ownerAllowPaths and allowPaths open the deletion', () => {
  const changes = [{ status: 'D' as const, path: 'cases/all.sh' }];
  assert.deepEqual(rules(base({ changes, task: { ownerAllowPaths: ['cases/*'] } })), []);
  assert.deepEqual(rules(base({ changes, task: { allowPaths: ['cases/*'] } })), []);
});

test('a protected append-only file gives the protected block only', () => {
  assert.deepEqual(rules(base({ changes: [{ status: 'D', path: 'docs/log.md' }] })), ['protected_path:docs/log.md']);
});

test('an owner-only append-only file gives the owner-only block only', () => {
  const input = base({ changes: [{ status: 'D', path: 'owner/x' }], config: { protectedGlobs: [], ownerOnlyGlobs: ['owner/*'], testGlobs: [], appendOnlyGlobs: ['owner/*'] } });
  assert.deepEqual(rules(input), ['owner_only_path:owner/x']);
});

test('a test-covered append-only file gives test_deleted and no second block', () => {
  assert.deepEqual(rules(base({ changes: [{ status: 'D', path: 'test/cases.sh' }] })), ['test_deleted:test/cases.sh']);
});

test('a test file in the append-only list is still blocked when deleted with allowTestEdits', () => {
  assert.deepEqual(
    rules(base({ changes: [{ status: 'D', path: 'test/cases.sh' }], task: { allowTestEdits: true } })),
    ['append_only_lost:test/cases.sh'],
  );
});

test('modifying an append-only file still works as before', () => {
  assert.deepEqual(rules(base({ changes: [{ status: 'M', path: 'cases/all.sh', removedLines: ['a'], addedLines: ['b'] }] })), ['append_only_lost:cases/all.sh']);
  assert.deepEqual(rules(base({ changes: [{ status: 'M', path: 'cases/all.sh', addedLines: ['b'] }] })), []);
});
