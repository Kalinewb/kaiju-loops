// A person's loop is a loop of their own project, and an attempt's loop is a loop of its task's project (schema 13).
// The database itself holds this, whatever writes the row, and removing a loop or a project works as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { setup } from './helpers/server.ts';

const ELSEWHERE = /loop of another project/;
const UNKNOWN = /FOREIGN KEY constraint failed/;

/** Two projects with a Build loop each, and a second loop in the first. */
function seed(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notch', 0), ('p2', 'V', 'Vibe', 0);
    INSERT INTO loops (project_id) VALUES ('p1'), ('p2');
    INSERT INTO loops (id, project_id, name, job, sort) VALUES ('l2', 'p1', 'Upkeep', 'maintain', 1);
    INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at)
      VALUES ('N-1', 'p1', 1, 'Task', 0, 0, 0), ('N-2', 'p1', 2, 'Task', 0, 0, 0), ('V-1', 'p2', 1, 'Task', 0, 0, 0);
  `);
}
function open(t: TestContext): DatabaseSync {
  const db = openDb(':memory:');
  t.after(() => db.close());
  seed(db);
  return db;
}
const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
const people = (db: DatabaseSync) => rows(db, 'SELECT * FROM people ORDER BY id');
const attempts = (db: DatabaseSync) => rows(db, 'SELECT * FROM attempts ORDER BY id');
const addPerson = (db: DatabaseSync, id: string, project: string, loop: string | null) =>
  db.prepare("INSERT INTO people (id, project_id, template, name, loop_id) VALUES (?,?,'engineer',?,?)").run(id, project, id, loop);
const addAttempt = (db: DatabaseSync, id: string, task: string, n: number, loop: string | null) =>
  db.prepare('INSERT INTO attempts (id, task_id, n, started_at, loop_id) VALUES (?,?,?,0,?)').run(id, task, n, loop);
const movePerson = (db: DatabaseSync, id: string, loop: string | null) => db.prepare('UPDATE people SET loop_id=? WHERE id=?').run(loop, id);
const moveAttempt = (db: DatabaseSync, id: string, loop: string | null) => db.prepare('UPDATE attempts SET loop_id=? WHERE id=?').run(loop, id);

test('a person is never added to, or moved to, a loop of another project', (t) => {
  const db = open(t);
  addPerson(db, 'build', 'p1', 'p1');
  addPerson(db, 'upkeep', 'p1', 'l2');
  addPerson(db, 'none', 'p1', null);
  addPerson(db, 'other', 'p2', 'p2');
  const before = people(db);
  for (const [project, loop] of [['p1', 'p2'], ['p2', 'p1'], ['p2', 'l2']]) {
    assert.throws(() => addPerson(db, 'wrong', project, loop), ELSEWHERE);
  }
  for (const [id, loop] of [['build', 'p2'], ['none', 'p2'], ['other', 'p1'], ['other', 'l2']]) {
    assert.throws(() => movePerson(db, id, loop), ELSEWHERE);
  }
  assert.deepEqual(people(db), before);
  for (const loop of ['p1', 'l2', null, 'p1']) {
    movePerson(db, 'none', loop);
    assert.equal(db.prepare("SELECT loop_id FROM people WHERE id='none'").get()?.loop_id, loop);
  }
});

test('an attempt is never added to, or moved to, a loop of another project', (t) => {
  const db = open(t);
  addAttempt(db, 'build', 'N-1', 1, 'p1');
  addAttempt(db, 'upkeep', 'N-1', 2, 'l2');
  addAttempt(db, 'none', 'N-1', 3, null);
  addAttempt(db, 'other', 'V-1', 1, 'p2');
  const before = attempts(db);
  for (const [task, loop] of [['N-2', 'p2'], ['V-1', 'p1'], ['V-1', 'l2']]) {
    assert.throws(() => addAttempt(db, 'wrong', task, 9, loop), ELSEWHERE);
  }
  for (const [id, loop] of [['build', 'p2'], ['none', 'p2'], ['other', 'p1'], ['other', 'l2']]) {
    assert.throws(() => moveAttempt(db, id, loop), ELSEWHERE);
  }
  assert.deepEqual(attempts(db), before);
  for (const loop of ['p1', 'l2', null, 'p1']) {
    moveAttempt(db, 'none', loop);
    assert.equal(db.prepare("SELECT loop_id FROM attempts WHERE id='none'").get()?.loop_id, loop);
  }
});

test('a person or an attempt changes project only without the old loop', (t) => {
  const db = open(t);
  addPerson(db, 'pe1', 'p1', 'l2');
  addAttempt(db, 'a1', 'N-1', 1, 'l2');
  const before = [people(db), attempts(db)];
  assert.throws(() => db.exec("UPDATE people SET project_id='p2' WHERE id='pe1'"), ELSEWHERE);
  assert.throws(() => db.exec("UPDATE attempts SET task_id='V-1' WHERE id='a1'"), ELSEWHERE);
  assert.deepEqual([people(db), attempts(db)], before);
  db.exec("UPDATE attempts SET task_id='N-2' WHERE id='a1'"); // another task of the same project keeps the loop
  db.exec("UPDATE people SET project_id='p2', loop_id=NULL WHERE id='pe1'");
  db.exec("UPDATE attempts SET task_id='V-1', loop_id=NULL WHERE id='a1'");
  assert.deepEqual(rows(db, 'SELECT project_id, loop_id FROM people'), [{ project_id: 'p2', loop_id: null }]);
  assert.deepEqual(rows(db, 'SELECT task_id, loop_id FROM attempts'), [{ task_id: 'V-1', loop_id: null }]);
});

test('a loop that does not exist is refused', (t) => {
  const db = open(t);
  assert.throws(() => addPerson(db, 'wrong', 'p1', 'nobody'), UNKNOWN);
  assert.throws(() => addAttempt(db, 'wrong', 'N-1', 1, 'nobody'), UNKNOWN);
  addPerson(db, 'pe1', 'p1', 'p1');
  addAttempt(db, 'a1', 'N-1', 1, 'p1');
  const before = [people(db), attempts(db)];
  assert.throws(() => movePerson(db, 'pe1', 'nobody'), UNKNOWN);
  assert.throws(() => moveAttempt(db, 'a1', 'nobody'), UNKNOWN);
  assert.deepEqual([people(db), attempts(db)], before);
});

test('removing a loop leaves its people and attempts without one', (t) => {
  const db = open(t);
  addPerson(db, 'pe1', 'p1', 'l2');
  addPerson(db, 'pe2', 'p1', 'p1');
  addAttempt(db, 'a1', 'N-1', 1, 'l2');
  addAttempt(db, 'a2', 'N-1', 2, 'p1');
  db.exec("DELETE FROM loops WHERE id='l2'");
  assert.deepEqual(people(db).map((r) => r.loop_id), [null, 'p1']);
  assert.deepEqual(attempts(db).map((r) => r.loop_id), [null, 'p1']);
});

test('a project with two loops, people, tasks and attempts is removed, and the other one stays whole', (t) => {
  const db = open(t);
  addPerson(db, 'pe1', 'p1', 'p1');
  addPerson(db, 'pe2', 'p1', 'l2');
  addPerson(db, 'pe3', 'p2', 'p2');
  addAttempt(db, 'a1', 'N-1', 1, 'p1');
  addAttempt(db, 'a2', 'N-2', 1, 'l2');
  addAttempt(db, 'a3', 'V-1', 1, 'p2');
  const tables = ['projects', 'loops', 'people', 'tasks', 'attempts'];
  const other = () => tables.map((table) => rows(db, `SELECT * FROM ${table} ORDER BY id`)
    .filter((r) => ['p2', 'pe3', 'V-1', 'a3'].includes(String(r.id))));
  const before = other();
  // Tasks and attempts do not go with their project by themselves, so they are removed first.
  db.exec("DELETE FROM attempts WHERE task_id IN ('N-1','N-2'); DELETE FROM tasks WHERE project_id='p1'; DELETE FROM projects WHERE id='p1'");
  assert.deepEqual(other(), before);
  assert.deepEqual(tables.map((table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n), [1, 1, 1, 1, 1]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a loop made with only its project is the Build loop, and a person can point at it', (t) => {
  const db = open(t);
  db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p3', 'T', 'Third', 0)");
  db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run('p3');
  addPerson(db, 'pe1', 'p3', 'p3');
  assert.deepEqual(rows(db, 'SELECT project_id, loop_id FROM people'), [{ project_id: 'p3', loop_id: 'p3' }]);
});

test('Undo still brings back a person that an Undo removed', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  seed(s.db);
  const added = await s.call('POST', '/api/projects/p1/people', { name: 'Ada', job_line: 'Builds things', template: 'engineer' });
  assert.equal(added.status, 201);
  movePerson(s.db, added.json.id, 'l2');
  const removed = await s.call('POST', `/api/undo/${added.headers.get('x-change-id')}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(people(s.db), []);
  const back = await s.call('POST', `/api/undo/${removed.json.changeId}`);
  assert.equal(back.status, 200);
  assert.deepEqual(rows(s.db, 'SELECT id, project_id, name FROM people'), [{ id: added.json.id, project_id: 'p1', name: 'Ada' }]);
});
