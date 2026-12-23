// A change that switches off an existing test, or runs only some, is refused like a deleted test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readGuardInput } from '../runner/guard-facts.ts';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { checkGuard } from '../shared/guard.ts';
import type { GuardInput } from '../shared/guard.ts';
import type { ChecksPayload } from '../shared/runner-api.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

const config: GuardInput['config'] = { protectedGlobs: [], ownerOnlyGlobs: [], testGlobs: ['test/*'] };
const run = (status: 'A' | 'M', path: string, addedLines: string[], task: GuardInput['task'] = {}) =>
  checkGuard({ changes: [{ status, path, addedLines, removedLines: [] }], uncommitted: false, task, config });
const rules = (status: 'A' | 'M', path: string, line: string) => run(status, path, [line]).map((b) => b.rule);

const OFF: Record<string, string[]> = {
  'test/a.test.ts': [
    "test.skip('a', () => {});", "it.only('a', fn);", 'describe.todo(', "suite . skip('s', fn);", 'test.describe.only(', 'it.skip.each([1])(', 'test.skip(',
    'test.skipIf(true)(', "it.runIf(false)('a', fn);",
    "xit('a', fn);", "xtest('a', fn);", "xdescribe('a', fn);", "xsuite('a', fn);", "xit.each([1])('a', fn);",
    "fit('a', fn);", "ftest('a', fn);", "fdescribe('a', fn);", "fsuite('a', fn);",
    "test('a', { skip: true }, fn);", "test('a', { only: true }, fn);", "test('a', { todo: 'later' }, fn);", "it('a', { timeout: 5, skip: process.env.CI }, fn);",
    "await t.test('a', { skip }, fn);", "test('a', { 'skip': true }, fn);", '  skip: true,', '  { only: true },', '  todo: "not yet",',
    't.skip();', "t.todo('later');",
    // What cannot be told from the one line counts.
    "const open = `unclosed; test.skip(a)", "x.replace(/'/g, ''); test.only('a', fn);", "/* why */ test.skip('a', fn);", "const url = 'http://x'; it.skip('a');",
  ],
  'test/a.test.jsx': ["it.skip('a', fn);"],
  'test/a.test.mjs': ["it.skip('a', fn);"],
  'test/a_test.py': [
    '@pytest.mark.skip', '@pytest.mark.skipif(sys.platform == "win32", reason="x")', '@pytest.mark.xfail', '    pytest.skip("later")', '    pytest.xfail("later")',
    '@unittest.skip("x")', '@unittest.skipIf(True, "x")', '@unittest.skipUnless(False, "x")', '    raise unittest.SkipTest("x")', '    self.skipTest("x")', '@skip("x")',
    'pytestmark = pytest.mark.skip',
  ],
  'test/a_test.go': ['\tt.Skip("later")', '\tt.SkipNow()', '\tt.Skipf("no %s", name)', '\tb.Skip()'],
  'test/a.rs': ['#[ignore]', '#[ignore = "slow"]', '#[test] #[ignore]', '#[cfg_attr(windows, ignore)]', "fn a<'a>() {} #[ignore]"],
  'test/ATest.java': ['@Disabled', '@Disabled("x")', '    @Ignore', '@org.junit.Ignore', '@DisabledOnOs(OS.LINUX)'],
  'test/ATest.kt': ['@Disabled', '@Ignore("x")'],
  'test/a_spec.rb': ['  skip', '    skip "later"', '  pending("x")', "  xit 'a' do", "  xdescribe 'A' do", "  fit 'a' do", "  it 'a', skip: true do", "  it 'a', :pending do"],
};

for (const [path, lines] of Object.entries(OFF)) {
  test(`every way to switch a test off is refused in ${path}`, () => {
    for (const line of lines) assert.deepEqual(rules('M', path, line), ['test_switched_off'], line);
  });
}

const FINE: Record<string, string[]> = {
  'test/a.test.ts': [
    "test('skips the empty rows', () => {});", "test('a', () => assert.equal(skip, 1));", "// test.skip('a')", "  x(); // it.only('a')", "/* describe.skip('a') */",
    '/* a comment that goes on: it.only(', "const s = 'test.skip(';", 'const s = "it.only(";', 'const s = `xit(`;', "assert.match(out, 'a \\' test.skip(');",
    "test('a', { skip: false }, fn);", '  only: false,', "const page = { offset: 2, skip: 10 };", 'model.fit(data);', 'function fit(width) {', 'limit.only(3);',
    "if (re.test(line)) rows.skip = 1;",
    'assert.match(out, /test.skip\\(/);',
  ],
  'test/a_test.py': ['# @pytest.mark.skip', 'x = "pytest.skip()"', "y = 'unittest.skip'", 'skip = 3'],
  'test/a_test.go': ['// t.Skip("x")', 's := "t.SkipNow()"', 'r.Skip(4)'],
  'test/a.rs': ['// #[ignore]', 'let s = "#[ignore]";', '/* #[ignore] */'],
  'test/ATest.java': ['// @Disabled', 'String s = "@Ignore";', '/* @Disabled */'],
  'test/a_spec.rb': ['# skip', "it 'does not skip rows' do", 'skip = 1', 'rows.skip(2)', 'expect(pending).to eq 1', '{ skip: 1 }', "model.fit(x)"],
  'test/notes.md': ['test.skip('],
};

test('words in a comment or a string, and ordinary code, do not count', () => {
  for (const [path, lines] of Object.entries(FINE)) for (const line of lines) assert.deepEqual(rules('M', path, line), [], `${path}: ${line}`);
});

test('the block names the path and each line, so the next attempt knows which', () => {
  assert.deepEqual(run('M', 'test/a.test.ts', ["test('b', fn);", "  test.skip('a', fn);", 'it.only(x)']), [{
    rule: 'test_switched_off', path: 'test/a.test.ts',
    tech: "existing test file switches tests off: test/a.test.ts\n  added:   test.skip('a', fn);\n  added: it.only(x)",
  }]);
});

test('an ordinary added test passes, and so does a skip that was there before', () => {
  assert.deepEqual(run('M', 'test/a.test.ts', ["test('b', () => {", '  assert.ok(true);', '});']), []);
  // Only added lines are read: the old `test.skip(` is not one of them.
  assert.deepEqual(run('M', 'test/a.test.ts', []), []);
});

test('a new test file may skip, but may not narrow the run', () => {
  for (const line of ["test.skip('a', fn);", "it.todo('a');", "xit('a', fn);", "test('a', { skip: true }, fn);"]) assert.deepEqual(rules('A', 'test/b.test.ts', line), [], line);
  for (const line of ["test.only('a', fn);", "describe.only('a', fn);", "fit('a', fn);", "fdescribe('a', fn);", "test('a', { only: true }, fn);"]) {
    assert.deepEqual(rules('A', 'test/b.test.ts', line), ['test_switched_off'], line);
  }
  assert.match(run('A', 'test/b.test.ts', ['it.only(a)'])[0].tech, /^new test file runs only some tests: test\/b\.test\.ts\n {2}added: it\.only\(a\)$/);
});

test('a file outside the test files is not read', () => {
  assert.deepEqual(rules('M', 'src/a.ts', "test.skip('a')"), []);
});

test('allow_test_edits and a path the owner opened let it pass', () => {
  for (const status of ['A', 'M'] as const) {
    assert.deepEqual(run(status, 'test/a.test.ts', ['it.only(a)'], { allowTestEdits: true }), []);
    assert.deepEqual(run(status, 'test/a.test.ts', ['it.only(a)'], { ownerAllowPaths: ['test/a.test.ts'] }), []);
  }
  // A task's own paths do not open a test.
  assert.equal(run('M', 'test/a.test.ts', ['it.only(a)'], { allowPaths: ['test/*'] }).length, 1);
});

test('the lines are read from a real repository, of a new test file too, whatever its attributes say', async (t) => {
  const remote = makeRemote(); const root = tempDir('vibmngr-guard-off-');
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  const seed = pushCommit(remote.remote, { 'test/a.test.ts': "test.skip('old', fn);\n", 'src/app.ts': 'x\n' }, 'Seed');
  const project = { id: 'p1', key: 'N', name: 'Notch', repo_url: remote.remote, main_branch: 'main' };
  const wt = await createWorktree(new RunnerHome(root), project, 'N-1', 1);
  const files = {
    'test/a.test.ts': "test.skip('old', fn);\ntest('new', fn);\n",
    'test/b.test.ts': "it.only('a', fn);\n",
    'src/new.ts': "it.only('a', fn);\n",
    '.gitattributes': 'test/b.test.ts binary\n',
  };
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(wt.dir, path)), { recursive: true }); writeFileSync(join(wt.dir, path), text); }
  sh(wt.dir, 'add', '-A'); sh(wt.dir, 'commit', '-q', '-m', 'The attempt');
  const payload = {
    project, base_sha: seed, task: { allow_test_edits: false }, ...config, appendOnlyGlobs: [], allowPaths: [], ownerAllowPaths: [],
  } as unknown as ChecksPayload;
  const blocks = checkGuard(await readGuardInput(wt.dir, sh(wt.dir, 'rev-parse', 'HEAD'), payload));
  assert.deepEqual(blocks.map((b) => [b.rule, b.path]), [['test_switched_off', 'test/b.test.ts']]);
});
