// A job that only looks gets one read-only run (server/engine/look-job.ts), so it is not told to start, run or measure
// anything, and people made before the ready-made texts said so are told the new ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../server/db.ts';
import { personInstructions } from '../server/engine/instructions.ts';
import { PERSON_TEMPLATES } from '../shared/presets.ts';

/** The job line and instructions of the five jobs as version 17 stored them. */
const OLD: Record<string, [string, string]> = {
  'qa-tester': [
    'Use the app like a person would and report the bugs you find.',
    'Start the app and use it the way a new person would. Try the main paths and the odd ones. For each problem, open a task that says what you did, what you expected and what happened.',
  ],
  'performance-auditor': [
    'Find what is slow or heavy and say where the time goes.',
    'Measure how long the main actions take and how much memory they use. Compare with earlier results. Open a task for anything that got slower, with the numbers and the likely cause.',
  ],
  'release-manager': [
    'Prepare each release: what is in it, what could go wrong, and when it can go out.',
    'List what changed since the last release in plain words. Note anything risky and anything still unfinished. Say whether the release is ready, and if not, what is missing.',
  ],
  'compatibility-tester': [
    'Check that the project still works with the versions of everything that uses it.',
    'Run the project against each supported version of what it depends on and what depends on it. Open a task for each combination that breaks, saying what failed.',
  ],
  'flaky-test-hunter': [
    'Find the tests that pass and fail by chance, and say why they do.',
    'Run the tests many times and note which ones give different results. For each one, find the likely cause, such as timing or shared state, and open a task that says how to fix it.',
  ],
};

/**
 * The parts of a text that tell the person to start, run, use or measure something: such a verb where a sentence or a
 * part of one begins. "You cannot start the app" says the opposite and is left out, up to the end of what it speaks of.
 */
function toldToRun(text: string): string[] {
  const rest = text.replace(/\bcannot\b.*?(?=,? so\b|[.;]|$)/gi, 'cannot');
  const told = /(?:^|[.;:,]\s+|\b(?:and|then|so|or|also|should|must)\s+)(?:start|run|use|measure|launch|execute|try (?:the|it))\b[^.;,]*/gi;
  return rest.match(told) ?? [];
}

test('the check for "told to run something" finds the old texts and lets a "you cannot" pass', () => {
  for (const id of ['qa-tester', 'compatibility-tester', 'flaky-test-hunter']) assert.notDeepEqual(toldToRun(OLD[id]![1]), [], id);
  assert.notDeepEqual(toldToRun(OLD['qa-tester']![0]), []);
  assert.notDeepEqual(toldToRun(OLD['performance-auditor']![1]), []);
  assert.notDeepEqual(toldToRun('You cannot run anything, so measure it by hand.'), []);
  assert.deepEqual(toldToRun('You cannot start, run or measure anything. Help the people who use it.'), []);
});

test('no job that may not change code is told to start, run, use or measure the app or the tests', () => {
  for (const [id, t] of Object.entries(PERSON_TEMPLATES)) {
    if (t.may === 'code') continue;
    assert.deepEqual(toldToRun(t.job_line), [], `${id}: job line`);
    assert.deepEqual(toldToRun(t.instructions), [], `${id}: instructions`);
  }
});

/** A data file of version 17 with these people, upgraded to the latest. */
function upgraded(people: { id: string; template: string; jobLine: string; instructions: string }[]): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  migrate(db, 17);
  db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notch', 1000)");
  const add = db.prepare("INSERT INTO people (id, project_id, template, name, job_line, instructions) VALUES (?, 'p1', ?, 'Ada', ?, ?)");
  for (const p of people) add.run(p.id, p.template, p.jobLine, p.instructions);
  migrate(db);
  return db;
}

test('a person upgraded from version 17 is told exactly the new instructions, without a job line in front', () => {
  const db = upgraded(Object.entries(OLD).map(([id, [jobLine, instructions]]) => ({ id, template: id, jobLine, instructions })));
  for (const id of Object.keys(OLD)) {
    assert.equal(personInstructions(db, id), PERSON_TEMPLATES[id]!.instructions, id);
    assert.equal(db.prepare('SELECT job_line FROM people WHERE id=?').get(id)!.job_line, PERSON_TEMPLATES[id]!.job_line, id);
  }
  db.close();
});

test("after the upgrade an owner's own line is still sent in front, and an owner's own instructions stay", () => {
  const line = 'Try the checkout on a small phone.';
  const own = 'Read only the checkout screens.';
  const people = Object.entries(OLD).flatMap(([id, [jobLine, instructions]]) => [
    { id: `${id}-line`, template: id, jobLine: line, instructions },
    { id: `${id}-full`, template: id, jobLine, instructions: own },
  ]);
  const db = upgraded(people);
  for (const id of Object.keys(OLD)) {
    assert.equal(personInstructions(db, `${id}-line`), `${line}\n\n${PERSON_TEMPLATES[id]!.instructions}`, id);
    assert.equal(personInstructions(db, `${id}-full`), own, id);
  }
  db.close();
});
