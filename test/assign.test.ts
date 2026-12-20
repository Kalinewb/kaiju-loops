import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignTask, DEFAULT_RULES, type AssignMatch, type AssignRule, type AssignTask } from '../shared/assign.ts';

const task = (over: Partial<AssignTask> = {}): AssignTask => ({
  id: 'N-153', kind: 'feature', failedAttempts: 0, title: 'Add an export button', areas: [], ...over,
});
const rule = (over: Partial<AssignRule> = {}): AssignRule => ({
  id: 'r', sort: 1, match: {}, personId: 'p', labelTech: 'tech label', labelPlain: 'Plain label', ...over,
});
const matches = (match: AssignMatch, over: Partial<AssignTask> = {}) =>
  assignTask(task(over), [rule({ match })]).rule !== null;

test('each default rule is chosen for a task built for it', () => {
  const cases: [Partial<AssignTask>, string, string, string | undefined][] = [
    [{ areas: ['database'] }, 'database-changes', 'strong', 'database-reviewer'],
    [{ failedAttempts: 2 }, 'failed-twice', 'strong', undefined],
    [{ title: 'Fix the spacing on the card' }, 'wording-and-spacing', 'small', undefined],
    [{}, 'everything-else', 'standard', undefined],
  ];
  for (const [over, id, tier, then] of cases) {
    const got = assignTask(task(over), DEFAULT_RULES);
    assert.equal(got.rule?.id, id);
    assert.equal(got.personId, 'engineer', id);
    assert.equal(got.tier, tier, id);
    assert.equal(got.thenPersonId, then, id);
  }
});

test('the first match wins when two match', () => {
  const got = assignTask(task({ areas: ['database'], failedAttempts: 2 }), DEFAULT_RULES);
  assert.equal(got.rule?.id, 'database-changes');
});

test('order follows sort, not array position', () => {
  const rules = [rule({ id: 'second', sort: 20 }), rule({ id: 'first', sort: 10 })];
  const got = assignTask(task(), rules);
  assert.equal(got.rule?.id, 'first');
  assert.match(got.reason.tech, /rule 1 /);
  assert.deepEqual(rules.map((r) => r.id), ['second', 'first'], 'the given list is left as it was');
});

test('each match key holds or not, and all present keys must hold', () => {
  const cases: [AssignMatch, Partial<AssignTask>, boolean][] = [
    [{}, {}, true],
    [{ failedMin: 2 }, { failedAttempts: 1 }, false],
    [{ failedMin: 2 }, { failedAttempts: 2 }, true],
    [{ failedMin: 2 }, { failedAttempts: 3 }, true],
    [{ area: 'database' }, { areas: ['login', 'database'] }, true],
    [{ area: 'database' }, { areas: ['login'] }, false],
    [{ kind: 'bug' }, { kind: 'bug' }, true],
    [{ kind: 'bug' }, {}, false],
    [{ size: 'L' }, { size: 'L' }, true],
    [{ size: 'L' }, { size: 'S' }, false],
    [{ size: 'L' }, {}, false],
    [{ area: 'database', failedMin: 2 }, { areas: ['database'], failedAttempts: 2 }, true],
    [{ area: 'database', failedMin: 2 }, { areas: ['database'] }, false],
    [{ area: 'database', failedMin: 2 }, { failedAttempts: 2 }, false],
    [{ words: [] }, {}, false],
  ];
  for (const [match, over, expected] of cases) {
    assert.equal(matches(match, over), expected, JSON.stringify([match, over]));
  }
});

test('words match whole words only, in the title or body, ignoring case', () => {
  const cases: [string, boolean][] = [
    ['spacing', true],
    ['Fix SPACING.', true],
    ['line-spacing', true],
    ['spacings', false],
    ['unspacing', false],
    ['spacing_unit', false],
    ['respacingé', false],
  ];
  for (const [text, expected] of cases) {
    assert.equal(matches({ words: ['spacing'] }, { title: text }), expected, `title: ${text}`);
    assert.equal(matches({ words: ['spacing'] }, { body: text }), expected, `body: ${text}`);
  }
  assert.equal(matches({ words: ['c++'] }, { title: 'Port the c++ part' }), true, 'a word is not read as a pattern');
});

test('with no rules the next free engineer takes it, in both wordings', () => {
  const got = assignTask(task(), []);
  assert.equal(got.rule, null);
  assert.equal(got.personId, null);
  assert.equal(got.tier, undefined);
  assert.match(got.reason.tech, /N-153: no assignment rule matched/);
  assert.equal(got.reason.plain, 'No rule matched this task, so the next free engineer takes it.');
});

test('the technical reason names the rule, its position, the tier and what matched', () => {
  const got = assignTask(task({ failedAttempts: 3 }), DEFAULT_RULES);
  assert.equal(got.reason.tech,
    'Task N-153: rule 2 "A task that failed twice → Engineer (strong)" matched (failed attempts 3 (at least 2)); tier strong.');
  assert.match(assignTask(task({ areas: ['database'] }), DEFAULT_RULES).reason.tech, /rule 1 .*area database.*tier strong/);
});

test('the plain reason is the plain label and then what happened', () => {
  assert.equal(assignTask(task({ failedAttempts: 2 }), DEFAULT_RULES).reason.plain,
    'A task that failed twice goes to an engineer. This task has failed 2 times. It gets a stronger setting.');
  assert.match(assignTask(task({ title: 'typo' }), DEFAULT_RULES).reason.plain, /It gets a lighter setting\.$/);
  assert.equal(assignTask(task(), DEFAULT_RULES).reason.plain,
    'Everything else goes to the next free engineer. This rule covers any task that reaches it. It gets the standard setting.');
  assert.equal(assignTask(task(), [rule({ labelPlain: 'All of it.' })]).reason.plain,
    'All of it. This rule covers any task that reaches it.');
});

test('a rule with no plain label gets one from its tier and match', () => {
  const made = (over: Partial<AssignRule>, t: Partial<AssignTask> = {}) =>
    assignTask(task(t), [rule({ labelPlain: ' ', ...over })]).reason.plain;
  assert.equal(made({ tier: 'strong', match: { failedMin: 2, size: 'L' } }, { failedAttempts: 2, size: 'L' }),
    'Tasks that have failed 2 times or more and are large go to the chosen person on a stronger setting. '
    + 'This task has failed 2 times and is a large task. It gets a stronger setting.');
  assert.match(made({}), /^Every task goes to the chosen person\. /);
});

test('no plain reason carries an id, path, command, hash or model name', () => {
  const tasks = [
    task(),
    task({ areas: ['database'] }),
    task({ failedAttempts: 5, size: 'M' }),
    task({
      id: 'N-9', kind: 'runner/git.ts', title: 'typo: run `git log` in shared/words.ts at 05c1993 with claude opus',
      areas: ['database', 'server/db.ts'],
    }),
  ];
  const extra = rule({
    labelPlain: '', tier: 'small',
    match: { area: 'server/db.ts', kind: 'runner/git.ts', words: ['claude', '05c1993'] },
  });
  const sets = [[], ...DEFAULT_RULES.map((r) => [r]), DEFAULT_RULES, [extra]];
  const banned = /\b[A-Z]+-\d+\b|[/\\`]|--|\.(ts|js|json|md)\b|\b(git|npm|node)\b|\b[0-9a-f]{7,40}\b|opus|sonnet|haiku|claude/i;
  for (const rules of sets) {
    for (const t of tasks) {
      const { reason } = assignTask(t, rules);
      assert.ok(reason.tech && reason.plain);
      assert.doesNotMatch(reason.plain, banned);
    }
  }
});
