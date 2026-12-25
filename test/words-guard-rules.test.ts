import assert from 'node:assert/strict';
import { test } from 'node:test';
import { words } from '../shared/words.ts';

const PATH = 'deep/folder/some_file.ts';
const START = 'Attempt 2 broke one of the project\'s rules for changes';
const TESTS_REMOVED = ': it removed existing tests or parts of them, so it was stopped. It goes back to be redone with the tests kept.';
const LINES_REMOVED = ': it removed lines from a file that may only grow, so it was stopped. It goes back to be redone with those lines kept.';
const GENERAL = ', such as touching something it may not touch, so it was stopped. It goes back to be redone within the rules.';

const SENTENCES: [string | undefined, string][] = [
  ['uncommitted', ': it left part of its work unsaved, so it was stopped. It goes back to be redone with all of its work saved.'],
  ['version_changed', ': it changed the project\'s version number, which only a release may do, so it was stopped. It goes back to be redone with the version left alone.'],
  ['dotfile_committed', ': it added a personal settings file that does not belong in the project, so it was stopped. It goes back to be redone without that file.'],
  ['append_only_lost', LINES_REMOVED],
  ['ledger_removed', LINES_REMOVED],
  ['append_only_exit', ': it added an early stop to a file that may only grow, so the rest of that file would no longer run. It was stopped and goes back to be redone without it.'],
  ['test_deleted', TESTS_REMOVED],
  ['test_lines_removed', TESTS_REMOVED],
  ['test_switched_off', ': it switched tests off or let only some of them run, so it was stopped. It goes back to be redone with all tests running.'],
  ['owner_only_path', ': it changed a file that only you may change, so it was stopped. It goes back to be redone with that file left alone.'],
  ['protected_path', ': it changed a protected file, so it was stopped. It goes back to be redone with that file left alone.'],
  [undefined, GENERAL],
  ['a_rule_nobody_knows', GENERAL],
  ['toString', GENERAL],
];

test('each change rule says what happened, without a file or a rule name', () => {
  for (const [rule, rest] of SENTENCES) {
    const said = words('guard_blocked', { n: 2, rule, path: PATH });
    assert.equal(said.plain, `${START}${rest}`, String(rule));
    assert.doesNotMatch(said.plain, /[_/]/, String(rule));
    assert.ok(!said.plain.includes(PATH), String(rule));
  }
});

test('the technical text still names the rule and the path', () => {
  for (const [rule] of SENTENCES) {
    const said = words('guard_blocked', { n: 2, rule, path: PATH });
    assert.equal(said.tech, `Attempt 2 refused by the change rules: ${rule ?? 'a rule'} (${PATH})`);
  }
});
