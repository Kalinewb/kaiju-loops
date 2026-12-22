// The owner's lessons reach the build and review payloads, and only those.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload, lessonsFor } from '../server/engine/payload.ts';
import { setup } from './helpers/server.ts';
import { addTask, joinMachine, seedProject } from './helpers/engine.ts';

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',1)").run(m.machine_id);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1','N-1',1,1)").run();
  let n = 0;
  const lesson = (project: string | null, text: string, active = 1) =>
    s.db.prepare("INSERT INTO lessons (id, project_id, text, source, active) VALUES (?,?,?,'feedback',?)").run(`l${++n}`, project, text, active);
  return { s, lesson };
}

test('lessonsFor gives active lessons of the project and of no project, newest first', (t) => {
  const w = world(); t.after(w.s.close);
  w.lesson('p1', 'first'); w.lesson(null, 'second'); w.lesson('p1', 'old news', 0); w.lesson('p2', 'elsewhere'); w.lesson('p1', '');
  assert.deepEqual(lessonsFor(w.s.db, 'p1'), ['second', 'first']);
});

test('lessonsFor gives at most 10 lessons, the newest, each cut to 300 characters', (t) => {
  const w = world(); t.after(w.s.close);
  for (let i = 1; i <= 12; i++) w.lesson('p1', `lesson ${i}`);
  const got = lessonsFor(w.s.db, 'p1');
  assert.equal(got.length, 10);
  assert.equal(got[0], 'lesson 12');
  assert.equal(got[9], 'lesson 3');
  w.lesson('p1', 'x'.repeat(500));
  assert.equal(lessonsFor(w.s.db, 'p1')[0].length, 300);
});

test('build and review payloads carry the lessons; checks and merge payloads never do', (t) => {
  const w = world(); t.after(w.s.close);
  w.lesson('p1', 'keep it small');
  for (const kind of ['build', 'review'] as const) assert.deepEqual((buildPayload(w.s.db, kind, 'N-1', 'a1') as { lessons?: string[] }).lessons, ['keep it small']);
  for (const kind of ['checks', 'merge'] as const) assert.equal('lessons' in buildPayload(w.s.db, kind, 'N-1', 'a1'), false);
});

test('a project with no lessons has no lessons key in the build and review payloads', (t) => {
  const w = world(); t.after(w.s.close);
  w.lesson('p2', 'not mine'); w.lesson('p1', 'gone', 0);
  for (const kind of ['build', 'review', 'checks'] as const) assert.equal('lessons' in buildPayload(w.s.db, kind, 'N-1', 'a1'), false);
});
