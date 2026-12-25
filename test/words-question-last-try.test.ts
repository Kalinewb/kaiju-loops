// The question asked when the tries are used up says in plain words how the last one ended, since the owner is asked what
// to try next.
import test from 'node:test';
import assert from 'node:assert/strict';
import { next } from '../shared/flow.ts';
import type { FlowEvent, Stage } from '../shared/flow.ts';
import { words } from '../shared/words.ts';

const OPENING = 'The engineers tried 3 times and did not get it working.';
const NEXT_STEP = 'Tell them what to try next, or drop the task.';
const PLAIN_WITHOUT = `${OPENING} ${NEXT_STEP}`;
const SENTENCES: Record<string, string> = {
  checks_failed: 'In the last try the change was built, but the tests did not pass.',
  build_failed: 'The last try produced no usable change.',
  review_blocked: 'In the last try the reviewer found problems that had to be fixed first.',
  guard_blocked: 'The last try broke one of the project\'s rules for changes.',
  conflict: 'The change from the last try could not be added to the main line.',
};

const ENDINGS: [string, string, Stage, FlowEvent][] = [
  ['failed tests', 'checks_failed', 'tests', { type: 'checks_done', result: { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: 'expected 3, got 4 in src/a.ts' } } }],
  ['a refusing reviewer', 'review_blocked', 'review', { type: 'review_done', result: { outcome: 'ok', verdict: { pass: false, blocking: 1, findings: [{ severity: 'blocking', text: 'The level is never refreshed.' }], summary: 'level never refreshed' } } }],
  ['a broken change rule', 'guard_blocked', 'tests', { type: 'checks_done', result: { outcome: 'blocked', blocks: [{ rule: 'test_deleted', path: 'test/a.test.ts', tech: 'test/a.test.ts was deleted' }] } }],
  ['a clash with newer work', 'conflict', 'merging', { type: 'merge_done', result: { outcome: 'conflict', files: ['src/theirs.txt'], base: 'origin/main', detail: 'd' } }],
  ['no usable change', 'build_failed', 'building', { type: 'build_done', result: { outcome: 'no_change', files_changed: [] } }],
];

for (const [name, code, stage, event] of ENDINGS) {
  test(`the question says that the last try ended in ${name}`, () => {
    const t = next({ id: 'N-1', stage, attemptsCount: 2, solo: false }, { id: 'a3', n: 3 }, event, { projectStage: 'development', maxAttempts: 3 });
    assert.ok(t?.question);
    assert.equal(t.question.body.code, 'question_attempts_cap');
    const { plain, tech } = words(t.question.body.code, t.question.body.params);
    assert.equal(plain, `${OPENING} ${code === 'guard_blocked' ? 'The last try broke one of the project\'s rules for changes: it removed existing tests or parts of them.' : SENTENCES[code]} ${NEXT_STEP}`);
    assert.doesNotMatch(plain, /npm|expected 3|src\/|test\/|origin|theirs|refreshed|deleted|_/);
    const { last_code: _, ...without } = t.question.body.params;
    assert.equal(tech, words('question_attempts_cap', without).tech);
  });
}

test('without a code, or with one the table does not know, the text is the one without a last try', () => {
  for (const last_code of [undefined, '', 'env_failed', 'toString', 'constructor', '__proto__']) {
    assert.equal(words('question_attempts_cap', { n: 3, last_code }).plain, PLAIN_WITHOUT, String(last_code));
  }
});

test('both questions use the same sentence for the same code', () => {
  for (const [code, sentence] of Object.entries(SENTENCES)) {
    for (const question of ['question_attempts_cap', 'question_cannot_split']) {
      assert.ok(words(question, { n: 3, last_code: code }).plain.includes(` ${sentence} `), `${question}: ${code}`);
    }
  }
});
