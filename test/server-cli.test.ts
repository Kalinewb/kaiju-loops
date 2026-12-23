import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { BUSY_WORDS, migrate, openData } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';
import { Auth } from '../server/auth.ts';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cli.ts');
const SAVED = 'Password saved. All existing logins were signed out.';
const SHORT = 'Password must be at least 12 characters.';
const OLD = 'old-throwaway-password';
const NEW = 'new-throwaway-password';

const tempDir = () => mkdtempSync(join(tmpdir(), 'vibmngr-cli-'));

/** Runs the command as its own program with a clean environment. */
function cli(dir: string, args: string[], opts: { password?: string; input?: string } = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir };
  if (opts.password !== undefined) env.VIBMNGR_NEW_PASSWORD = opts.password;
  const r = spawnSync(process.execPath, [CLI, ...args], { env, input: opts.input ?? '', encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A data folder with the owner's password already set. */
function dataWithPassword(): string {
  const dir = tempDir();
  const db = openData(dir);
  new Auth(db).setPassword(OLD);
  db.close();
  return dir;
}

function reopen<T>(dir: string, fn: (auth: Auth, db: DatabaseSync) => T): T {
  const db = openData(dir);
  try { return fn(new Auth(db), db); } finally { db.close(); }
}

test('a password in VIBMNGR_NEW_PASSWORD is saved and verifies after reopening', () => {
  const dir = dataWithPassword();
  const r = cli(dir, ['set-password'], { password: NEW });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(SAVED), r.out);
  reopen(dir, (auth) => {
    assert.equal(auth.check(NEW), true);
    assert.equal(auth.check(OLD), false);
  });
});

test('a too-short password exits 1 with the sentence and keeps the old password', () => {
  const dir = dataWithPassword();
  const r = cli(dir, ['set-password'], { password: 'short' });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(SHORT), r.out);
  assert.ok(!r.out.includes(SAVED));
  reopen(dir, (auth) => assert.equal(auth.check(OLD), true));
});

test('saving a password signs out every existing login', () => {
  const dir = dataWithPassword();
  const token = reopen(dir, (auth) => auth.createSession().token);
  reopen(dir, (auth) => assert.equal(auth.validSession(token), true));
  const r = cli(dir, ['set-password'], { password: NEW });
  assert.equal(r.code, 0, r.out);
  reopen(dir, (auth, db) => {
    assert.equal(auth.validSession(token), false);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 0);
  });
});

test('no argument lists the commands and exits 0', () => {
  const r = cli(tempDir(), []);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes('node server/cli.ts set-password'), r.out);
});

test('a password piped on stdin is read', () => {
  const dir = dataWithPassword();
  const r = cli(dir, ['set-password'], { input: `${NEW}\n` });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(SAVED), r.out);
  reopen(dir, (auth) => assert.equal(auth.check(NEW), true));
});

test('empty stdin ends with exit 1 and a plain sentence, no Node warning', () => {
  const dir = dataWithPassword();
  const r = cli(dir, ['set-password'], { input: '' });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(SHORT), r.out);
  assert.doesNotMatch(r.out, /unsettled|warning:/i);
  reopen(dir, (auth) => assert.equal(auth.check(OLD), true));
});

test('a data folder held by another write transaction gives the busy sentence and exit 1', () => {
  // Older data, so that opening it must write (as test/server-open-data-busy.test.ts does).
  const dir = tempDir();
  const file = join(dir, 'vibmngr.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, LATEST_VERSION - 1);
  db.close();

  const other = new DatabaseSync(file);
  other.exec('BEGIN IMMEDIATE');
  try {
    const r = cli(dir, ['set-password'], { password: NEW });
    assert.equal(r.code, 1, r.out);
    assert.ok(r.out.includes(BUSY_WORDS), r.out);
    assert.doesNotMatch(r.out, /unsettled|warning:/i);
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
});
