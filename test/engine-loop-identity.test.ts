// A loop has an id, a name, a job and a wake-up rule of its own (schema 10), and a project can have more than one. The
// project's Build loop is the one whose id is the project's id, and nothing that already worked changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { record, undo } from '../server/changes.ts';
import { migrate, openDb } from '../server/db.ts';
import '../server/routes/loops.ts'; // registers Undo for the table 'loops'

/** The last schema in which `loops.project_id` was the primary key. */
const BEFORE = 9;

function open(t: TestContext, version?: number): DatabaseSync {
  const db = version === undefined ? openDb(':memory:') : new DatabaseSync(':memory:');
  t.after(() => db.close());
  if (version !== undefined) {
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, version);
  }
  return db;
}
const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
const addProject = (db: DatabaseSync, id: string) => db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,0)').run(id, id, id);
const loopIds = (db: DatabaseSync, project: string) => db.prepare('SELECT id FROM loops WHERE project_id=? ORDER BY id').all(project).map((r) => r.id);

test('an old loop keeps every value and becomes the Build loop', (t) => {
  const db = open(t, BEFORE);
  db.exec("INSERT INTO presets (id, name) VALUES ('pre1', 'Small team')");
  addProject(db, 'p1');
  const old = {
    project_id: 'p1', state: 'stopping', preset_id: 'pre1', goal: 'half', finish_by: 9000, week_share: 75, engineers_max: 3,
    batch_merges: 7, batch_age_s: 100, max_attempts: 4, state_reason_code: 'loop_stopping', state_reason_tech: 'stopping',
    state_reason_plain: 'The loop is stopping.', state_reason_plain_by: 'model', stuck_failures: 5, stuck_hours: 48, started_at: 8000,
  };
  const columns = Object.keys(old);
  assert.deepEqual(columns, db.prepare("SELECT name FROM pragma_table_info('loops') ORDER BY cid").all().map((c) => c.name), 'every old column is set');
  db.prepare(`INSERT INTO loops (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(old));
  migrate(db);
  Object.assign(old, { asked_at: null, asked_people: null }); // schema 15 and 16: an old loop was never asked
  assert.deepEqual(rows(db, 'SELECT * FROM loops'), [{ ...old, id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, reserve_pct: 0, sort: 0, of_team: 0 }]);
});

test('the people and attempts that exist point at the Build loop, and lose only the pointer with it', (t) => {
  const db = open(t, BEFORE);
  addProject(db, 'p1');
  db.exec(`
    INSERT INTO loops (project_id) VALUES ('p1');
    INSERT INTO people (id, project_id, template, name) VALUES ('pe1', 'p1', 'engineer', 'Ada');
    INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES ('N-1', 'p1', 1, 'Task', 0, 0, 0);
    INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1', 'N-1', 1, 0);
  `);
  migrate(db);
  const pointers = () => rows(db, 'SELECT (SELECT loop_id FROM people) AS person, (SELECT loop_id FROM attempts) AS attempt');
  assert.deepEqual(pointers(), [{ person: 'p1', attempt: 'p1' }]);
  db.exec("DELETE FROM loops WHERE id='p1'");
  assert.deepEqual(pointers(), [{ person: null, attempt: null }]);
});

test('a loop made with only its project gets the project id, and there is never a second one', (t) => {
  const db = open(t);
  addProject(db, 'p1');
  const ignored = () => db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run('p1').changes;
  assert.equal(ignored(), 1);
  assert.deepEqual(loopIds(db, 'p1'), ['p1']);
  // With one loop.
  assert.equal(ignored(), 0);
  assert.throws(() => db.exec("INSERT INTO loops (project_id) VALUES ('p1')"), /UNIQUE constraint failed/);
  assert.deepEqual(loopIds(db, 'p1'), ['p1']);
  // With two.
  db.exec("INSERT INTO loops (id, project_id, job) VALUES ('second', 'p1', 'maintain')");
  assert.equal(ignored(), 0);
  assert.throws(() => db.exec("INSERT INTO loops (project_id) VALUES ('p1')"), /UNIQUE constraint failed/);
  assert.deepEqual(loopIds(db, 'p1'), ['p1', 'second']);
});

test('a second loop is stored for the same project, also before the Build loop', (t) => {
  const db = open(t);
  addProject(db, 'p1');
  db.exec("INSERT INTO loops (id, project_id, name, job, wakes, wakes_arg, reserve_pct, sort) VALUES ('second', 'p1', 'Look after', 'maintain', 'every_n_merges', 5, 50, 1)");
  assert.equal(db.prepare("INSERT OR IGNORE INTO loops (project_id) VALUES ('p1')").run().changes, 1);
  assert.deepEqual(rows(db, 'SELECT id, name, job, wakes, wakes_arg, reserve_pct, sort FROM loops ORDER BY sort'), [
    { id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, reserve_pct: 0, sort: 0 },
    { id: 'second', name: 'Look after', job: 'maintain', wakes: 'every_n_merges', wakes_arg: 5, reserve_pct: 50, sort: 1 },
  ]);
});

test('removing a project removes its loops, and no other project\'s', (t) => {
  const db = open(t);
  addProject(db, 'p1');
  addProject(db, 'p2');
  db.exec("INSERT INTO loops (project_id) VALUES ('p1'); INSERT INTO loops (id, project_id) VALUES ('second', 'p1'); INSERT INTO loops (project_id) VALUES ('p2')");
  db.exec("DELETE FROM projects WHERE id='p1'");
  assert.deepEqual(rows(db, 'SELECT id FROM loops'), [{ id: 'p2' }]);
});

test('an unknown job or wake-up rule is refused, and every schedule a person can have is accepted', (t) => {
  const db = open(t);
  addProject(db, 'p1');
  db.exec("INSERT INTO loops (project_id) VALUES ('p1')");
  for (const job of ['build', 'maintain', 'check']) db.prepare('UPDATE loops SET job=?').run(job);
  assert.throws(() => db.exec("UPDATE loops SET job='release'"), /CHECK constraint failed/);
  assert.throws(() => db.exec("UPDATE loops SET wakes='weekly'"), /CHECK constraint failed/);
  assert.throws(() => db.exec('UPDATE loops SET reserve_pct=51'), /CHECK constraint failed/);
  assert.throws(() => db.exec('UPDATE loops SET reserve_pct=-1'), /CHECK constraint failed/);
  // Read from the schema, so a schedule added to people later is noticed here.
  const people = db.prepare("SELECT sql FROM sqlite_master WHERE name='people'").get()!.sql as string;
  const runs = [...people.match(/runs IN \(([^)]*)\)/)![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  assert.ok(runs.length >= 8, `only ${runs.length} schedules found: the look at the schema is broken`);
  for (const wakes of runs) {
    db.prepare('UPDATE loops SET wakes=?').run(wakes);
    assert.equal(db.prepare('SELECT wakes FROM loops').get()!.wakes, wakes);
  }
});

test('an Undo line recorded before the upgrade still undoes a loop\'s start', (t) => {
  const db = open(t, BEFORE);
  addProject(db, 'p1');
  const stopped = { state: 'stopped', state_reason_code: null, state_reason_tech: null, state_reason_plain: null, state_reason_plain_by: null, started_at: null };
  const running = { state: 'running', state_reason_code: 'loop_running', state_reason_tech: 'running', state_reason_plain: 'The loop is running.', state_reason_plain_by: 'template', started_at: 5000 };
  db.prepare(`INSERT INTO loops (project_id, ${Object.keys(running).join(', ')}) VALUES ('p1',?,?,?,?,?,?)`).run(...Object.values(running));
  const change = record(db, { actor: 'owner', via: 'login', table: 'loops', rowId: 'p1', before: stopped, after: running });
  migrate(db);
  undo(db, change);
  assert.deepEqual(rows(db, `SELECT ${Object.keys(stopped).join(', ')} FROM loops WHERE id='p1'`), [stopped]);
});
