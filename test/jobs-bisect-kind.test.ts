import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openDb, userVersion } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';

// The jobs table of schema 1 and 2 refuses the kind 'bisect'. Schema 3 rebuilds the table to allow it. These tests
// prove the new kind is stored, a kind that is not listed is still refused, and that the rebuild loses nothing:
// every job, every row that points at a job, the columns, the foreign keys and the four indexes.

const ALL = { build: 'build', checks: 'checks', review: 'review', merge: 'merge', batch: 'batch', deploy: 'deploy', role: 'role', plain: 'plain' };
const INDEXES = ['idx_jobs_claim', 'idx_jobs_lease', 'idx_jobs_project', 'idx_jobs_task'];
const ROW_COUNT = 4;

const all = (db: DatabaseSync, sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args).map((r) => ({ ...r }));

/** Everything about the jobs table that must not change but the one word of the kind check. */
function shape(db: DatabaseSync) {
  return {
    columns: all(db, 'SELECT cid, name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)', 'jobs'),
    foreignKeys: all(db, 'SELECT id, seq, "table", "from", "to", on_update, on_delete, "match" FROM pragma_foreign_key_list(?) ORDER BY id, seq', 'jobs'),
    indexes: all(db, "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='jobs' AND sql IS NOT NULL ORDER BY name"),
    indexColumns: INDEXES.map((n) => all(db, 'SELECT seqno, name FROM pragma_index_info(?) ORDER BY seqno', n)),
    text: (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'").get() as { sql: string }).sql,
  };
}

/** Rows that point at a job, and the jobs themselves, as they stand. */
function rowsOf(db: DatabaseSync) {
  return {
    jobs: all(db, 'SELECT * FROM jobs ORDER BY id'),
    modelRuns: all(db, 'SELECT * FROM model_runs ORDER BY id'),
    checkRuns: all(db, 'SELECT * FROM check_runs ORDER BY id'),
  };
}

/** A queued, a leased and a done job, a job that nothing points at, and rows that point at jobs. Valid in schema 1 and 2. */
function seed(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO machines (id, name, state) VALUES ('m1', 'Laptop', 'ready');
    INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p1', 'N', 'Notch', 'm1', 1000);
    INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at)
      VALUES ('N-1', 'p1', 1, 'First task', 'ready', 1000, '[{"cmd":"npm test","expect":"exit0"}]', 1000, 1000);
    INSERT INTO attempts (id, task_id, n, started_at) VALUES ('a1', 'N-1', 1, 1000);
    INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, machine_id, priority, payload, state, lease_until, created_at, started_at, ended_at, result) VALUES
      ('j-queued', 'build',  'N-1', 'a1', 'p1', 'm1', 5, '{"task":"N-1"}', 'queued', NULL, 1100, NULL, NULL, NULL),
      ('j-leased', 'checks', 'N-1', 'a1', 'p1', 'm1', 3, '{"layer":"full"}', 'leased', 9000, 1200, 1300, NULL, NULL),
      ('j-done',   'batch',  NULL,  NULL, 'p1', 'm1', 0, '{}', 'done', NULL, 1400, 1500, 1600, '{"ok":true,"tree":"abc"}'),
      ('j-alone',  'merge',  'N-1', NULL, 'p1', NULL, 1, '{"a":[1,2]}', 'failed', NULL, 1700, 1750, 1800, '{"ok":false}');
    INSERT INTO model_runs (id, job_id, attempt_id, task_id, project_id, role, started_at, ended_at, cost_usd, state) VALUES
      ('mr-leased', 'j-leased', 'a1', 'N-1', 'p1', 'builder', 1300, NULL, NULL, 'ok'),
      ('mr-done',   'j-done',   NULL,  NULL,  'p1', 'planner', 1500, 1600, 0.25, 'ok'),
      ('mr-nojob',  NULL,       NULL,  NULL,  'p1', 'planner', 1700, 1800, 0.5, 'ok');
    INSERT INTO check_runs (id, job_id, attempt_id, layer, cmd, tree_sha, exit, ok, duration_ms) VALUES
      ('cr-leased', 'j-leased', 'a1', 'own',  'npm run typecheck', 'abc', NULL, 0, NULL),
      ('cr-done',   'j-done',   NULL,  'full', 'npm test', 'abc', 0, 1, 1234),
      ('cr-nojob',  NULL,       NULL,  'static', 'npm run build', 'abc', 0, 1, 99);
  `);
}

const insertJob = (db: DatabaseSync, id: string, kind: string) =>
  db.prepare("INSERT INTO jobs (id, kind, project_id, created_at) VALUES (?, ?, 'p1', 0)").run(id, kind);

test('on a fresh database a bisect job is stored and a kind that is not listed is still refused', () => {
  const db = openDb(':memory:');
  assert.equal(userVersion(db), LATEST_VERSION);
  db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notch', 0)");
  insertJob(db, 'j-bisect', 'bisect');
  assert.deepEqual(all(db, "SELECT id, kind, state FROM jobs WHERE id = 'j-bisect'"), [{ id: 'j-bisect', kind: 'bisect', state: 'queued' }]);
  for (const kind of Object.values(ALL)) insertJob(db, `j-${kind}`, kind); // the older kinds are all still allowed
  assert.throws(() => insertJob(db, 'j-nonsense', 'nonsense'), /CHECK/);
  assert.throws(() => insertJob(db, 'j-case', 'Bisect'), /CHECK/);
  assert.throws(() => insertJob(db, 'j-empty', ''), /CHECK/);
  assert.equal(all(db, 'SELECT count(*) AS n FROM jobs')[0]!.n, 1 + Object.keys(ALL).length);
  db.close();
});

test('the jobs table of schema 1 and 2 refuses bisect, so the new migration is what allows it', () => {
  for (const v of [1, 2]) {
    const db = new DatabaseSync(':memory:');
    migrate(db, v);
    db.exec("INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notch', 0)");
    assert.throws(() => insertJob(db, 'j-bisect', 'bisect'), /CHECK/, `schema ${v}`);
    db.close();
  }
});

for (const from of [1, 2]) {
  test(`a database at version ${from} keeps every job, every row that points at a job, its columns, keys and four indexes`, () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db, from);
    assert.equal(userVersion(db), from);
    seed(db);
    const before = { rows: rowsOf(db), shape: shape(db) };
    assert.equal(before.rows.jobs.length, ROW_COUNT);
    assert.deepEqual(before.shape.indexes.map((i) => i.name), INDEXES);
    assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);

    migrate(db);
    assert.equal(userVersion(db), LATEST_VERSION);
    const after = { rows: rowsOf(db), shape: shape(db) };

    // Every job column of every job, and every row that points at a job, is what it was.
    assert.deepEqual(after.rows.jobs, before.rows.jobs);
    assert.deepEqual(after.rows.modelRuns, before.rows.modelRuns);
    assert.deepEqual(after.rows.checkRuns, before.rows.checkRuns);
    assert.equal(after.rows.modelRuns.length, 3);
    assert.equal(after.rows.checkRuns.length, 3);
    // The same columns, defaults, foreign keys and the four indexes, on the same columns, with the same text.
    assert.deepEqual(after.shape.columns, before.shape.columns);
    assert.deepEqual(after.shape.foreignKeys, before.shape.foreignKeys);
    assert.deepEqual(after.shape.foreignKeys.map((f) => f.from).sort(), ['attempt_id', 'machine_id', 'project_id', 'task_id']);
    assert.deepEqual(after.shape.indexes, before.shape.indexes);
    assert.deepEqual(after.shape.indexColumns, before.shape.indexColumns);
    // The table's own text differs by the one word, and nothing else.
    assert.ok(before.shape.text.includes("'role','plain')"));
    assert.equal(after.shape.text, before.shape.text.replace("'role','plain')", "'role','plain','bisect')"));
    // Nothing is left over from the rebuild.
    assert.deepEqual(all(db, "SELECT name FROM sqlite_master WHERE name LIKE 'jobs%' AND type = 'table'"), [{ name: 'jobs' }]);
    assert.equal(all(db, "SELECT count(*) AS n FROM sqlite_master WHERE tbl_name = 'jobs_keep'")[0]!.n, 0);
    assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
    assert.equal(all(db, 'PRAGMA foreign_keys')[0]!.foreign_keys, 1);
    assert.equal(all(db, 'PRAGMA defer_foreign_keys')[0]!.defer_foreign_keys, 0, 'the deferral ends with the migration');

    // The new kind is stored, and the keys still hold: a job needs its project, a run needs its job.
    insertJob(db, 'j-bisect', 'bisect');
    assert.throws(() => insertJob(db, 'j-nonsense', 'nonsense'), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO jobs (id, kind, project_id, created_at) VALUES ('j-x', 'build', 'nope', 0)").run(), /FOREIGN KEY/);
    assert.throws(() => db.prepare("INSERT INTO check_runs (id, job_id, layer, cmd) VALUES ('cr-x', 'nope', 'full', 'npm test')").run(), /FOREIGN KEY/);
    assert.throws(() => db.prepare("DELETE FROM jobs WHERE id = 'j-done'").run(), /FOREIGN KEY/, 'a job a run points at cannot be removed');
    // The indexes are used by the claim and lease queries.
    const plan = (sql: string) => all(db, `EXPLAIN QUERY PLAN ${sql}`).map((r) => String(r.detail)).join(' ');
    assert.match(plan("SELECT id FROM jobs WHERE state = 'queued' AND machine_id = 'm1' AND kind = 'build' ORDER BY priority"), /idx_jobs_claim/);
    assert.match(plan("SELECT id FROM jobs WHERE task_id = 'N-1'"), /idx_jobs_task/);
    db.close();
  });
}

test('a data file at version 1 is upgraded by opening it, with its jobs and the runs that point at them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-bisect-'));
  try {
    const file = join(dir, 'vibmngr.db');
    const old = new DatabaseSync(file);
    old.exec('PRAGMA journal_mode = WAL');
    old.exec('PRAGMA foreign_keys = ON');
    migrate(old, 1);
    seed(old);
    const before = rowsOf(old);
    old.close();

    const db = openDb(file); // foreign keys on, as in service
    assert.equal(userVersion(db), LATEST_VERSION);
    assert.deepEqual(rowsOf(db), before);
    assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
    insertJob(db, 'j-bisect', 'bisect');
    assert.equal(all(db, "SELECT count(*) AS n FROM jobs WHERE kind = 'bisect'")[0]!.n, 1);
    db.close();

    // Opened again, nothing changes.
    const again = openDb(file);
    assert.equal(all(again, 'SELECT count(*) AS n FROM jobs')[0]!.n, ROW_COUNT + 1);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a database whose foreign keys are off while it is upgraded also keeps everything', () => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  assert.equal(all(db, 'PRAGMA foreign_keys')[0]!.foreign_keys, 0);
  migrate(db, 1);
  seed(db);
  const before = rowsOf(db);
  migrate(db);
  assert.deepEqual(rowsOf(db), before);
  db.exec('PRAGMA foreign_keys = ON');
  assert.deepEqual(all(db, 'PRAGMA foreign_key_check'), []);
  db.close();
});
