// What the owner writes on a person card goes with that person's jobs: a build carries the assigned person's, a review the
// working Reviewer's. Checks and merges run no model and carry none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { personInstructions } from '../server/engine/instructions.ts';
import { buildPayload } from '../server/engine/payload.ts';
import type { BuildPayload, ReviewPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, seedProject } from './helpers/engine.ts';

interface Person { id: string; template: string; instructions?: string; job_line?: string; working?: number }

function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, head_sha, base_sha, files_changed) VALUES ('a1','N-1',1,?,'abc','def',?)")
    .run(clock().now, JSON.stringify(['README.md']));
  const person = (p: Person) => s.db.prepare('INSERT INTO people (id, project_id, template, name, instructions, job_line, working) VALUES (?,?,?,?,?,?,?)')
    .run(p.id, 'p1', p.template, p.id, p.instructions ?? '', p.job_line ?? '', p.working ?? 1);
  const engineer = (p: Partial<Person> = {}) => { person({ id: 'eng', template: 'engineer', ...p }); s.db.prepare("UPDATE tasks SET assignee_person_id='eng'").run(); };
  const review = () => buildPayload(s.db, 'review', 'N-1', 'a1') as ReviewPayload;
  const build = () => buildPayload(s.db, 'build', 'N-1', 'a1') as BuildPayload;
  return { db: s.db, person, engineer, review, build };
}

test('the build carries the engineer\'s instructions and the review the Reviewer\'s, and never the other\'s', (t) => {
  const w = world(t);
  w.engineer({ instructions: '  Make the smallest change.\nAdd a test.\n', job_line: 'Writes the code.' });
  w.person({ id: 'rev', template: 'reviewer', instructions: 'Look for lost data.', job_line: 'Reads every change.' });
  assert.equal(w.build().instructions, 'Writes the code.\n\nMake the smallest change.\nAdd a test.');
  assert.equal(w.review().instructions, 'Reads every change.\n\nLook for lost data.');
});

test('blank instructions give the job line, and with both blank there is no instructions key', (t) => {
  const w = world(t);
  w.engineer({ instructions: ' \n\t', job_line: ' Writes the code. ' });
  w.person({ id: 'rev', template: 'reviewer', job_line: 'Reads every change.' });
  assert.equal(w.build().instructions, 'Writes the code.');
  assert.equal(w.review().instructions, 'Reads every change.');
  w.db.prepare("UPDATE people SET instructions='  ', job_line='\n'").run();
  assert.equal('instructions' in w.build(), false);
  assert.equal('instructions' in w.review(), false);
});

test('with no working Reviewer the review has no instructions key, although the engineer has some', (t) => {
  const w = world(t);
  w.engineer({ instructions: 'Make the smallest change.' });
  assert.equal('instructions' in w.review(), false);
  w.person({ id: 'rev', template: 'reviewer', instructions: 'Look for lost data.', working: 0 });
  assert.equal('instructions' in w.review(), false);
  assert.equal(w.review().person_id, 'eng');
  assert.equal(w.build().instructions, 'Make the smallest change.');
});

test('a task that nobody is assigned to is built with no instructions key', (t) => {
  const w = world(t);
  w.person({ id: 'eng', template: 'engineer', instructions: 'Make the smallest change.' });
  assert.equal('instructions' in w.build(), false);
  assert.equal(personInstructions(w.db, null), undefined);
  assert.equal(personInstructions(w.db, undefined), undefined);
  assert.equal(personInstructions(w.db, 'nobody'), undefined);
});

test('checks and merge payloads never carry instructions', (t) => {
  const w = world(t);
  w.engineer({ instructions: 'Make the smallest change.' });
  w.person({ id: 'rev', template: 'reviewer', instructions: 'Look for lost data.' });
  for (const kind of ['checks', 'merge'] as const) assert.equal('instructions' in buildPayload(w.db, kind, 'N-1', 'a1'), false, kind);
});
