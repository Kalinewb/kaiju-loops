import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGuard, matchesGlob } from '../shared/guard.ts';
import type { GuardChange, GuardInput, GuardRule } from '../shared/guard.ts';

// The first table is loop/tests/guard-test.sh ported under its own names. Where the shell test built a git repo,
// the diff of that repo is written out here.

const notch: GuardInput['config'] = {
  protectedGlobs: ['AGENTS.md', 'dev/upstream/*', 'dev/suite.sh', 'system/*', 'pam.d/*'],
  ownerOnlyGlobs: ['AGENTS.md', 'system/*', 'pam.d/*'],
  testGlobs: ['dev/*.sh', 'dev/*.py', 'dev/tests/*', 'tests/*'],
};
/** The same repository, but its suite is a runner that may gain cases. */
const profiles: GuardInput['config'] = { ...notch, appendOnlyGlobs: ['dev/suite.sh'] };

const added = (path: string): GuardChange => ({ status: 'A', path });
const modified = (path: string, addedLines: string[] = [], removedLines: string[] = []): GuardChange => ({ status: 'M', path, addedLines, removedLines });
const deleted = (path: string): GuardChange => ({ status: 'D', path });

interface Case {
  name: string;
  changes: GuardChange[];
  want: GuardRule[];
  task?: GuardInput['task'];
  config?: GuardInput['config'];
  versions?: GuardInput['versions'];
  uncommitted?: boolean;
}

const run = (c: Omit<Case, 'name' | 'want'>) => checkGuard({
  changes: c.changes, versions: c.versions, uncommitted: c.uncommitted ?? false, task: c.task ?? {}, config: c.config ?? notch,
});
const rules = (c: Omit<Case, 'name' | 'want'>) => run(c).map((b) => b.rule);

const ported: Case[] = [
  { name: 'ordinary code change is clean', changes: [modified('Bar.qml', ['more'])], want: [] },
  { name: 'adding a test line is clean', changes: [modified('dev/a.sh', ['check three'])], want: [] },
  { name: 'adding a test file is clean', changes: [added('dev/b.sh')], want: [] },
  { name: 'removing a test line blocks', changes: [modified('dev/a.sh', [], ['check two'])], want: ['test_lines_removed'] },
  { name: 'allow_test_edits permits it', changes: [modified('dev/a.sh', [], ['check two'])], task: { allowTestEdits: true }, want: [] },
  { name: 'deleting a test blocks', changes: [deleted('dev/a.sh')], want: ['test_deleted'] },
  { name: 'protected AGENTS.md blocks', changes: [modified('AGENTS.md', ['x'])], want: ['owner_only_path'] },
  { name: 'protected dev/upstream blocks', changes: [added('dev/upstream/X.js')], want: ['protected_path'] },
  { name: 'allow_paths permits a protected path', changes: [added('dev/upstream/X.js')], task: { allowPaths: ['dev/upstream/*'] }, want: [] },
  { name: 'allow_paths cannot permit an owner-only path', changes: [modified('AGENTS.md', ['x'])], task: { allowPaths: ['AGENTS.md'] }, want: ['owner_only_path'] },
  { name: 'allow_paths cannot permit root-side files', changes: [added('pam.d/x')], task: { allowPaths: ['*'] }, want: ['owner_only_path'] },
  { name: 'owner_allow_paths permits an owner-only path', changes: [modified('AGENTS.md', ['x'])], task: { ownerAllowPaths: ['AGENTS.md'] }, want: [] },
  { name: 'rewriting a test line blocks', changes: [modified('dev/a.sh', ['check ONE'], ['check one'])], want: ['test_lines_removed'] },
  { name: "owner_allow_paths lets the owner's test file be rewritten", changes: [modified('dev/a.sh', ['check ONE'], ['check one'])], task: { ownerAllowPaths: ['dev/a.sh'] }, want: [] },
  {
    name: 'version bump blocks',
    changes: [modified('manifest.json', ['{"id":"x","version":"1.0.1"}'], ['{"id":"x","version":"1.0.0"}'])],
    versions: [{ path: 'manifest.json', before: '1.0.0', after: '1.0.1' }], want: ['version_changed'],
  },
  { name: 'appending to the ledger is clean', changes: [modified('UPSTREAM-LEDGER.md', ['row2'])], want: [] },
  { name: 'rewriting the ledger blocks', changes: [modified('UPSTREAM-LEDGER.md', ['other'], ['row'])], want: ['ledger_removed'] },
  { name: 'system/ blocks', changes: [added('system/x.rules')], want: ['owner_only_path'] },
  { name: 'uncommitted change blocks', changes: [modified('Bar.qml', ['more'])], uncommitted: true, want: ['uncommitted'] },
  { name: 'a committed home dotfile blocks', changes: [added('.gitconfig')], want: ['dotfile_committed'] },
  { name: 'append-only runner may gain a case', changes: [modified('dev/suite.sh', ['case three'])], config: profiles, want: [] },
  { name: 'append-only runner may not lose a line', changes: [modified('dev/suite.sh', [], ['case two'])], config: profiles, want: ['append_only_lost', 'test_lines_removed'] },
  { name: 'append-only runner may not gain an early exit', changes: [modified('dev/suite.sh', ['exit 0'])], config: profiles, want: ['append_only_exit'] },
  { name: 'the same runner stays protected in a repo without append_only', changes: [modified('dev/suite.sh', ['case three'])], want: ['protected_path'] },
];

for (const c of ported) test(c.name, () => assert.deepEqual(rules(c), c.want));

// Where the order of the decisions, or an edge of one rule, changes the answer.
const edges: Case[] = [
  { name: 'owner_allow_paths is asked before the owner-only list', changes: [added('system/x')], task: { ownerAllowPaths: ['system/*'] }, want: [] },
  { name: 'allow_paths does not open a test to be cut', changes: [modified('dev/a.sh', [], ['check two'])], task: { allowPaths: ['dev/a.sh'] }, want: ['test_lines_removed'] },
  { name: 'allow_test_edits also permits deleting a test', changes: [deleted('tests/a')], task: { allowTestEdits: true }, want: [] },
  { name: 'allow_test_edits does not open a protected path', changes: [modified('dev/suite.sh', [], ['case two'])], task: { allowTestEdits: true }, want: ['protected_path'] },
  { name: 'a removed blank line, or one that starts with a dash, is still a removed line', changes: [modified('tests/a', [], ['', '-- note'])], want: ['test_lines_removed'] },
  { name: 'a deleted append-only runner is a protected path and a deleted test', changes: [deleted('dev/suite.sh')], config: profiles, want: ['protected_path', 'test_deleted'] },
  { name: 'allow_paths opens an append-only runner', changes: [modified('dev/suite.sh', ['exit 0'])], config: profiles, task: { allowPaths: ['dev/suite.sh'] }, want: [] },
  { name: 'an indented exit, or a word that only starts like one, does not end the runner', changes: [modified('dev/suite.sh', ['  exit 1', 'exit_code=0', 'returned=1'])], config: profiles, want: [] },
  { name: 'a top-level return ends the runner too', changes: [modified('dev/suite.sh', ['return'])], config: profiles, want: ['append_only_exit'] },
  { name: 'deleting the ledger blocks', changes: [deleted('UPSTREAM-LEDGER.md')], want: ['ledger_removed'] },
  { name: 'a new ledger is clean', changes: [added('UPSTREAM-LEDGER.md')], want: [] },
  { name: 'a version in a manifest deeper down counts', changes: [modified('plugins/a/manifest.json')], versions: [{ path: 'plugins/a/manifest.json', before: '1', after: '2' }], want: ['version_changed'] },
  { name: 'dropping the version is a change of version', changes: [modified('manifest.json')], versions: [{ path: 'manifest.json', before: '1.0.0', after: '' }], want: ['version_changed'] },
  { name: 'a manifest whose version stayed is clean', changes: [modified('manifest.json')], versions: [{ path: 'manifest.json', before: '1.0.0', after: '1.0.0' }], want: [] },
  { name: 'a new manifest may name its version', changes: [added('manifest.json')], versions: [{ path: 'manifest.json', before: '', after: '1.0.0' }], want: [] },
  { name: 'only a file called manifest.json has a release version', changes: [modified('old-manifest.json')], versions: [{ path: 'old-manifest.json', before: '1', after: '2' }], want: [] },
  { name: 'the owner opening a dotfile does not make it a delivery', changes: [added('.claude/settings.json')], task: { ownerAllowPaths: ['*'] }, want: ['dotfile_committed'] },
  { name: 'a dotfile name further down is an ordinary file', changes: [added('web/.npmrc'), added('.gitignore'), added('docs/.claude/x')], want: [] },
  { name: 'no changes and nothing left over is clean', changes: [], want: [] },
];

for (const c of edges) test(c.name, () => assert.deepEqual(rules(c), c.want));

test('every home dotfile and folder is refused', () => {
  const paths = ['.bashrc', '.bash_profile', '.profile', '.gitconfig', '.mcp.json', '.npmrc', '.claude/a/b', '.cache/a', '.npm/a', '.local/bin/a'];
  assert.deepEqual(run({ changes: paths.map(added) }).map((b) => [b.rule, b.path]), paths.map((p) => ['dotfile_committed', p]));
});

test('several blocks come from one input, in the order of the changes, with uncommitted last', () => {
  const blocks = run({
    changes: [deleted('tests/a'), modified('Bar.qml', ['x']), modified('AGENTS.md', ['x']), added('.npmrc'), modified('dev/suite.sh', [], ['case two'])],
    uncommitted: true,
  });
  assert.deepEqual(blocks.map((b) => [b.rule, b.path]), [
    ['test_deleted', 'tests/a'],
    ['owner_only_path', 'AGENTS.md'],
    ['dotfile_committed', '.npmrc'],
    ['protected_path', 'dev/suite.sh'],
    ['test_lines_removed', 'dev/suite.sh'],
    ['uncommitted', undefined],
  ]);
});

test('every block says technically what was wrong and where', () => {
  const all = [...ported, ...edges].flatMap(run);
  const seen = new Set(all.map((b) => b.rule));
  const every: GuardRule[] = ['owner_only_path', 'protected_path', 'test_deleted', 'test_lines_removed', 'ledger_removed', 'version_changed', 'dotfile_committed', 'append_only_lost', 'append_only_exit', 'uncommitted'];
  assert.deepEqual([...seen].sort(), every.sort());
  for (const b of all) {
    assert.ok(b.tech.trim(), b.rule);
    if (b.path !== undefined) assert.ok(b.tech.includes(b.path.split('/').at(-1)!), `${b.rule}: ${b.tech}`);
  }
});

test('the technical text names the lost lines for the next attempt, and keeps them short', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `case ${i} ${'x'.repeat(300)}`);
  const [block] = run({ changes: [modified('tests/a', [], lines)] });
  const [head, ...shown] = block.tech.split('\n');
  assert.equal(head, 'existing test lost 12 line(s): tests/a');
  assert.equal(shown.length, 8);
  assert.equal(shown[0], `  lost: ${lines[0].slice(0, 200)}`);
});

const globs: [name: string, glob: string, path: string, want: boolean][] = [
  ['a plain name matches itself', 'AGENTS.md', 'AGENTS.md', true],
  ['the whole path must match', 'AGENTS.md', 'web/AGENTS.md', false],
  ['a dot is only a dot', 'AGENTS.md', 'AGENTSxmd', false],
  ['star crosses slashes', 'docs/*', 'docs/design/screens.md', true],
  ['star crosses slashes in the middle', 'dev/*.sh', 'dev/tests/a.sh', true],
  ['star may be nothing', 'dev/*.sh', 'dev/.sh', true],
  ['star needs what comes before it', 'docs/*', 'docs', false],
  ['star matches a name that starts with a dot', '*', '.claude/settings.json', true],
  ['question mark is one character', 'a?.ts', 'ab.ts', true],
  ['question mark is not zero', 'a?.ts', 'a.ts', false],
  ['question mark is not two', 'a?.ts', 'abc.ts', false],
  ['question mark may be a slash', 'a?b', 'a/b', true],
  ['question mark takes one letter outside the basic plane', 'a?', 'a\u{1F600}', true],
  ['class', 'v[12].md', 'v2.md', true],
  ['class misses', 'v[12].md', 'v3.md', false],
  ['class with a range', 'v[0-9]', 'v7', true],
  ['negated class with !', 'v[!0-9]', 'v7', false],
  ['negated class with ^', 'v[^0-9]', 'vx', true],
  ['a ] first is part of the class', 'a[]x]', 'a]', true],
  ['a dash last is part of the class', 'a[x-]', 'a-', true],
  ['a range written backwards holds nothing', 'a[z-ab]', 'am', false],
  ['the rest of such a class still counts', 'a[z-ab]', 'ab', true],
  ['a class that never closes is literal', 'a[1', 'a[1', true],
  ['a backslash makes a star literal', 'a\\*', 'a*', true],
  ['a literal star matches no other text', 'a\\*', 'ab', false],
  ['other signs are literal', 'a+(b){c}|d$^.ts', 'a+(b){c}|d$^.ts', true],
  ['braces are not alternatives', '{a,b}', 'a', false],
];

for (const [name, glob, path, want] of globs) test(`glob: ${name}`, () => assert.equal(matchesGlob(path, glob), want));
