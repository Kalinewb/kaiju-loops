// The question after the last try names the change rule that try broke, in the words of the task's history.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { attemptFailure } from '../server/engine/attempt-failure.ts';
import type { FailedAttempt } from '../server/engine/attempt-failure.ts';
import { next } from '../shared/flow.ts';
import type { GuardRule } from '../shared/guard.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const GENERAL = 'The last try broke one of the project\'s rules for changes.';
const named = (found: string) => `${GENERAL.slice(0, -1)}: ${found}.`;
const TESTS = 'it removed existing tests or parts of them';
const LINES = 'it removed lines from a file that may only grow';
const FOUND: Record<GuardRule, string> = {
  owner_only_path: 'it changed a file that only you may change',
  protected_path: 'it changed a protected file',
  test_deleted: TESTS,
  test_lines_removed: TESTS,
  test_switched_off: 'it switched tests off or let only some of them run',
  uncommitted: 'it left part of its work unsaved',
  version_changed: 'it changed the project\'s version number, which only a release may do',
  dotfile_committed: 'it added a personal settings file that does not belong in the project',
  append_only_lost: LINES,
  ledger_removed: LINES,
  append_only_exit: 'it added an early stop to a file that may only grow, so the rest of that file would no longer run',
};
const QUESTIONS = ['question_attempts_cap', 'question_cannot_split'];
const ask = (code: string, rule?: string) => words(code, { n: 3, last_code: 'guard_blocked', last_rule: rule }).plain;

test('every rule gives its own sentence in both questions', () => {
  for (const question of QUESTIONS) {
    for (const [rule, found] of Object.entries(FOUND)) {
      const plain = ask(question, rule);
      assert.ok(plain.includes(` ${named(found)} `), `${question}: ${rule}: ${plain}`);
      assert.doesNotMatch(plain, /[_/]|goes back/, `${question}: ${rule}`);
    }
  }
});

test('no rule, or an unknown one, gives the general sentence', () => {
  for (const question of QUESTIONS) {
    for (const rule of [undefined, '', 'a_rule_nobody_knows', 'toString', 'constructor', '__proto__']) {
      assert.ok(ask(question, rule).includes(` ${GENERAL} `), `${question}: ${String(rule)}`);
    }
  }
});

test('a rule is not said after a try that ended another way', () => {
  for (const question of QUESTIONS) {
    const plain = words(question, { n: 3, last_code: 'checks_failed', last_rule: 'test_deleted' }).plain;
    assert.ok(!plain.includes(TESTS), plain);
  }
});

test('the history says the same words about each rule as before', () => {
  const stopped = (how: string) => `, so it was stopped. It goes back to be redone ${how}.`;
  const rest: Record<GuardRule, string> = {
    owner_only_path: stopped('with that file left alone'),
    protected_path: stopped('with that file left alone'),
    test_deleted: stopped('with the tests kept'),
    test_lines_removed: stopped('with the tests kept'),
    test_switched_off: stopped('with all tests running'),
    uncommitted: stopped('with all of its work saved'),
    version_changed: stopped('with the version left alone'),
    dotfile_committed: stopped('without that file'),
    append_only_lost: stopped('with those lines kept'),
    ledger_removed: stopped('with those lines kept'),
    append_only_exit: '. It was stopped and goes back to be redone without it.',
  };
  for (const [rule, found] of Object.entries(FOUND)) {
    assert.equal(words('guard_blocked', { n: 2, rule }).plain,
      `Attempt 2 broke one of the project's rules for changes: ${found}${rest[rule as GuardRule]}`, rule);
  }
});

const block = (rule: GuardRule, path: string) => ({ rule, path, tech: `${rule}: ${path}` });
// The test rule that matters most comes last, so the first block would be the wrong answer.
const SEVERAL = [block('protected_path', 'locked.txt'), block('test_deleted', 'test/gone.test.ts'), block('test_switched_off', 'test/off.test.ts')];

test('the question at the cap names the rule the history names', () => {
  const t = next({ id: 'N-1', stage: 'tests', attemptsCount: 2, solo: false }, { id: 'a3', n: 3 },
    { type: 'checks_done', result: { outcome: 'blocked', blocks: SEVERAL } }, { projectStage: 'development', maxAttempts: 3 });
  assert.ok(t?.question && t.attemptEnd?.fail);
  assert.ok(words(t.attemptEnd.fail.code, t.attemptEnd.fail.params).plain.includes(FOUND.test_switched_off));
  assert.ok(words(t.question.body.code, t.question.body.params).plain.includes(` ${named(FOUND.test_switched_off)} `));
});

/** A project with a product manager and one task, whose three tries are all refused for several rules. */
function refused(t: TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c); const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { maxAttempts: 3 });
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-strong', tier: 'strong', label: 'S' }]), c.now);
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort, working) VALUES ('pm1','p1','pm','Product manager','v1','strong','high',1)").run();
  const claim = (): ClaimedJob => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: unknown) => { c.tick(); finishWork(ctx, m.machine_id, job.id, { result: result as JobResult }); };
  for (let i = 0; i < 3; i++) {
    finish(claim(), { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
    finish(claim(), { outcome: 'blocked', blocks: SEVERAL });
  }
  const decline = () => {
    finish(claim(), { outcome: 'ok', answer: { can_split: false, reason: 'One file.', children: [] } });
    return one<{ body_plain: string }>(s.db, 'SELECT body_plain FROM questions').body_plain;
  };
  return { db: s.db, decline };
}

test('the question after a declined split names the rule the history names', (t) => {
  const w = refused(t);
  assert.ok(one<{ fail_plain: string }>(w.db, 'SELECT fail_plain FROM attempts WHERE n=3').fail_plain.includes(FOUND.test_switched_off));
  const plain = w.decline();
  assert.ok(plain.includes(` ${named(FOUND.test_switched_off)} `), plain);
  assert.doesNotMatch(plain, /[_/]|goes back/);
});

for (const stored of ['null', '"a text"', '7', '{"blocks":"all"}', '{"blocks":[null,7,{"tech":"x"},{"tech":"y","rule":7}]}']) {
  test(`a stored result of ${stored} gives the general sentence`, (t) => {
    const w = refused(t);
    w.db.prepare("UPDATE jobs SET result=? WHERE kind='checks'").run(stored);
    const a = one<FailedAttempt>(w.db, 'SELECT id, outcome, fail_tech, review_verdict FROM attempts WHERE n=3');
    assert.equal(attemptFailure(w.db, a).rule, undefined);
    const plain = w.decline();
    assert.ok(plain.includes(` ${GENERAL} `), plain);
  });
}
