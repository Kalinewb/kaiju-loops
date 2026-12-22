import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, openDb, schemaHash } from '../server/db.ts';

// The pinned schema hashes (server-migrations.test.ts) are only worth what `schemaHash` notices.

const storedSql = (db: DatabaseSync, name: string) => {
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name) as { sql: string } | undefined;
  assert.ok(row, `${name} exists`);
  return row.sql;
};

/** Drops the index or trigger and makes it again from `sql`. */
function remake(db: DatabaseSync, type: 'INDEX' | 'TRIGGER', name: string, sql: string): void {
  db.exec(`DROP ${type} ${name}`);
  db.exec(sql);
}

/** The stored text with `from` replaced, failing when `from` is not there, so that no case changes nothing by accident. */
function changed(sql: string, from: string, to: string): string {
  assert.ok(sql.includes(from), `"${from}" is in: ${sql}`);
  return sql.replace(from, to);
}

test('another body of a trigger changes the hash, other white space does not', () => {
  const db = openDb(':memory:');
  const before = schemaHash(db);
  const sql = storedSql(db, 'loops_default_id');

  remake(db, 'TRIGGER', 'loops_default_id', sql.replace(/\s+/g, '\n\t  '));
  assert.notEqual(storedSql(db, 'loops_default_id'), sql, 'the stored text really differs');
  assert.equal(schemaHash(db), before);

  remake(db, 'TRIGGER', 'loops_default_id', changed(sql, 'SET id = NEW.project_id', "SET id = 'other'"));
  assert.notEqual(schemaHash(db), before);
  db.close();
});

test('an index without its UNIQUE, or on another expression, changes the hash', () => {
  const db = openDb(':memory:');
  const before = schemaHash(db);
  const sql = storedSql(db, 'idx_loops_identity');

  remake(db, 'INDEX', 'idx_loops_identity', changed(sql, 'UNIQUE ', ''));
  assert.notEqual(schemaHash(db), before);

  remake(db, 'INDEX', 'idx_loops_identity', changed(sql, 'coalesce(id, project_id)', 'coalesce(project_id, id)'));
  assert.notEqual(schemaHash(db), before);

  remake(db, 'INDEX', 'idx_loops_identity', sql);
  assert.equal(schemaHash(db), before, 'the same index again is the same schema');
  db.close();
});

test('an index that gets a WHERE part changes the hash', () => {
  const db = openDb(':memory:');
  const before = schemaHash(db);
  remake(db, 'INDEX', 'idx_people_loop', `${storedSql(db, 'idx_people_loop')} WHERE loop_id IS NOT NULL`);
  assert.notEqual(schemaHash(db), before);
  db.close();
});

test('people and attempts are looked up by loop through their index', () => {
  const db = openDb(':memory:');
  for (const [table, index] of [['people', 'idx_people_loop'], ['attempts', 'idx_attempts_loop']]) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE loop_id = ?`).all('l1') as { detail: string }[];
    assert.match(plan.map((r) => r.detail).join('\n'), new RegExp(`\\b${index}\\b`), table);
  }
  db.close();
});

test('a fresh database and one upgraded from version 1 have the same hash', () => {
  const fresh = openDb(':memory:');
  const upgraded = new DatabaseSync(':memory:');
  upgraded.exec('PRAGMA foreign_keys = ON');
  migrate(upgraded, 1);
  migrate(upgraded);
  assert.equal(schemaHash(upgraded), schemaHash(fresh));
  fresh.close();
  upgraded.close();
});
