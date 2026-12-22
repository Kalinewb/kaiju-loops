import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PLAIN, applyPlain, readPlain } from '../server/engine/plain.ts';
import { ATTEMPT_FAILURE_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, joinMachine, one, seedProject, T0 } from './helpers/engine.ts';

const REFUSED = [
  'Sonnet 5.6 could not finish.',
  'The Opus model gave up.',
  'It was tried with sonnet 5.',
  'GPT-5 did not answer.',
  'gpt-4o did not answer.',
  'Claude 5 stopped early.',
  'It ran claude-opus.',
  'git rebase failed.',
  'It tried Git push twice.',
  'Running npx vitest failed.',
  'The step cargo test failed.',
  'It stopped at --force.',
  'The mistake is in db.ts.',
  'It could not read package.json.',
  'The tests exited with code 1.',
  'The command ended with exit code 137.',
  // the other forms of the same rules
  'Haiku answered too late.',
  'Fable could not finish.',
  'It asked gpt 4 again.',
  'It asked GPT4 again.',
  '--force was used.',
  'The step ended with exit 1.',
  'The step exited 2.',
];

const PASSED = [
  'Claude reached its usage limit, so this is tried again later.',
  'The computer went to sleep before the work was done.',
  'Two changes touched the same part, so they could not be put together.',
  'The reviewer found that a wrong password was let through 3 times.',
  'The page took 4.5 seconds to open, which is too slow.',
  'A yarn shop would not see its prices.',
  'The cargo list was empty.',
  'The way out (exit) button did nothing.',
  'It was nearly done - only the last test failed.',
];

test('a model name, a command, a flag, a file name or an exit code is refused', () => {
  for (const plain of REFUSED) assert.equal(readPlain({ plain }), null, plain);
});

test('plain sentences that only look alike pass unchanged', () => {
  for (const plain of PASSED) assert.equal(readPlain({ plain }), plain, plain);
});

test('a refused answer keeps the template and marks fallback; a passing one is written and marked model', () => {
  const template = 'The checks failed, so the change was not kept.';
  const tech = 'attempt 1 failed: checks';
  const { db } = setup();
  seedProject(db, joinMachine(db).machine_id);
  addTask(db, 'N-2', 2);
  db.prepare("INSERT INTO attempts (id, task_id, n, started_at, fail_code, fail_tech, fail_plain, fail_plain_by) VALUES ('a1','N-1',1,?,'checks_failed',?,?,'template')").run(T0, tech, template);
  const row = () => ({ ...one<object>(db, "SELECT fail_tech AS tech, fail_plain AS plain, fail_plain_by AS by FROM attempts WHERE id='a1'") });

  assert.equal(applyPlain(db, 'attempts', 'a1', { plain: 'git rebase failed.' }), true);
  assert.deepEqual(row(), { tech, plain: template, by: 'fallback' });

  assert.equal(applyPlain(db, 'attempts', 'a1', { plain: PASSED[2] }), true);
  assert.deepEqual(row(), { tech, plain: PASSED[2], by: 'model' });
});

test('the product\'s own attempt failure sentences are not refused by the new rules', () => {
  // What readPlain already refused before the model, command, flag, file and exit code rules.
  const older = [/`/, /\b[A-Za-z]+-\d+\b/, /\b[0-9a-f]{7,}\b/i, /\//, /npm /i, /\.sh/i];
  for (const code of ATTEMPT_FAILURE_CODES) {
    const { plain } = words(code);
    if (plain.length > MAX_PLAIN || older.some((re) => re.test(plain))) continue;
    assert.equal(readPlain({ plain }), plain, code);
  }
});
