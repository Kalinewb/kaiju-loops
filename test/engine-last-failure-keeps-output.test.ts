// What the next engineer is told about a failure keeps the end of the output, however long the failing command is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lastFailure } from '../server/engine/payload.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, seedProject } from './helpers/engine.ts';

const COMMAND = `npm test -- ${'x'.repeat(4000)}`.slice(0, 4000);
const OUTPUT = `${'o'.repeat(5000)}\nAssertionError: the very end`;
const HEADING = 'Output of the failing command (end):';
const RULES_HEADING = 'The change broke these rules, so no check was run. Put back every line that is listed as lost, and undo the rest:';

interface Failure { outcome: string; tech: string; job?: 'checks' | 'merge'; result?: unknown; findings?: string[] }

/** The last failure of a task whose one attempt ended this way. */
function told(f: Failure): string {
  const s = setup(); const c = clock();
  seedProject(s.db, joinMachine(s.db).machine_id);
  const verdict = f.findings ? JSON.stringify({ findings: f.findings.map((text) => ({ severity: 'blocking', text })) }) : null;
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, fail_tech, review_verdict) VALUES ('a1','N-1',1,?,?,?,?,?)")
    .run(c.now, c.now, f.outcome, f.tech, verdict);
  if (f.job) {
    s.db.prepare("INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, created_at, result) VALUES ('j1',?,'N-1','a1','p1',?,?)")
      .run(f.job, c.now, JSON.stringify(f.result));
  }
  return lastFailure(s.db, 'N-1') ?? '';
}

const checksFailed = (tech: string, output: string): Failure =>
  ({ outcome: 'checks_failed', tech, job: 'checks', result: { failed: { cmd: COMMAND, exit: 1, output_tail: output } } });
const mergeSentBack = (tech: string, output: string): Failure =>
  ({ outcome: 'conflict', tech, job: 'merge', result: { why: 'checks', failed: { cmd: COMMAND, exit: 1, output_tail: output } } });
const reviewBlocked = (tech: string, findings: string[]): Failure => ({ outcome: 'review_blocked', tech, findings });
const rulesBroken = (tech: string, rules: string[], detail: string): Failure =>
  ({ outcome: 'checks_failed', tech, job: 'checks', result: { blocks: rules.map((r) => ({ tech: r })), detail } });

for (const [name, make] of [['failed checks', checksFailed], ['a merge sent back', mergeSentBack]] as const) {
  test(`${name} with a long command keeps the end of the output and the start of the technical text`, () => {
    const tech = `The command failed (exit 1): ${COMMAND}`;
    const text = told(make(tech, OUTPUT));
    assert.ok(text.endsWith(`${HEADING}\n${OUTPUT.slice(-2000)}`));
    assert.ok(text.startsWith(tech.slice(0, 500)));
    assert.ok(text.includes('…\n'));
    assert.equal(text.length, 4000);
  });
}

test('a blocked review with a long technical text keeps both findings', () => {
  const text = told(reviewBlocked('t'.repeat(4000), ['The sum is wrong.', 'No test covers it.']));
  assert.ok(text.endsWith('…\nReviewer: The sum is wrong.\nReviewer: No test covers it.'));
  assert.equal(text.length, 4000);
});

test('broken change rules with a long technical text are all still named', () => {
  const rules = ['one', 'two', 'three'].map((n) => `Rule ${n} was broken.\n${'l'.repeat(3000)}`);
  const text = told(rulesBroken('t'.repeat(19_000), rules, 'Nothing was run.'));
  for (const n of ['one', 'two', 'three']) assert.ok(text.includes(`- Rule ${n} was broken.`), n);
  assert.ok(text.startsWith('t'.repeat(500)));
  assert.ok(text.endsWith('Nothing was run.'));
  assert.equal(text.length, 20_000);
});

test('a short failure of each kind is told word for word, with nothing cut', () => {
  assert.equal(told(checksFailed('Checks failed.', 'boom')), `Checks failed.\n${HEADING}\nboom`);
  assert.equal(told(mergeSentBack('The merge failed.', 'boom')), `The merge failed.\n${HEADING}\nboom`);
  assert.equal(told(reviewBlocked('Blocked.', ['Fix it.'])), 'Blocked.\nReviewer: Fix it.');
  assert.equal(told(rulesBroken('Refused.', ['A test was removed.'], 'Nothing was run.')),
    `Refused.\n${RULES_HEADING}\n- A test was removed.\nNothing was run.`);
});

test('a long technical text with nothing after it is its first 4000 characters', () => {
  const tech = 'abcdefghij'.repeat(600);
  assert.equal(told({ outcome: 'checks_failed', tech }), tech.slice(0, 4000));
});

test('findings that alone are over the limit leave the first 500 characters of the technical text', () => {
  const tech = 'abcdefghij'.repeat(400);
  const finding = 'f'.repeat(5000);
  const text = told(reviewBlocked(tech, [finding]));
  assert.equal(text, `${tech.slice(0, 499)}…\nReviewer: ${finding}`.slice(0, 4000));
});
