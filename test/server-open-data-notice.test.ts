import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BUSY_MS, BUSY_WORDS, UPDATE_COPIES, migrate, openData, openDataOrStop, userVersion } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';

const STOPPED = 'VibMngr did not start';
const AGAIN = 'start VibMngr again';
const OLDER = LATEST_VERSION - 1;
const NOTICE = /^VibMngr saved a safety copy of your data in (.+) before opening it, /;

const tempDir = () => mkdtempSync(join(tmpdir(), 'vibmngr-notice-'));

function run(t: TestContext, dir: string): { codes: number[]; lines: string[]; db: DatabaseSync | undefined } {
  const lines: string[] = [];
  const codes: number[] = [];
  const say = t.mock.method(console, 'error', (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
  const exit = t.mock.method(process, 'exit', (code?: number) => {
    codes.push(code as number);
    throw new Error('exit called');
  });
  let db: DatabaseSync | undefined;
  try {
    db = openDataOrStop(dir, STOPPED, AGAIN);
  } catch (e) {
    if (!(e instanceof Error) || e.message !== 'exit called') throw e;
  } finally {
    say.mock.restore();
    exit.mock.restore();
  }
  return { codes, lines, db };
}

function olderData(): { dir: string; file: string } {
  const dir = tempDir();
  const file = join(dir, 'vibmngr.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, OLDER);
  assert.equal(userVersion(db), OLDER);
  db.close();
  return { dir, file };
}

test('a busy start prints only the busy sentence but still made the copy; the good start then says the notice once', (t) => {
  const { dir, file } = olderData();
  const other = new DatabaseSync(file);
  let held = false;
  t.after(() => {
    if (held) other.exec('ROLLBACK');
    other.close();
  });
  other.exec('BEGIN IMMEDIATE');
  held = true;

  const stopped = run(t, dir);
  const sentence = `${STOPPED}. ${BUSY_WORDS} Then ${AGAIN}.`;
  assert.deepEqual(stopped.codes, [1]);
  assert.deepEqual(stopped.lines, [sentence]);
  assert.ok(!stopped.lines.some((l) => l.includes('safety copy') || l.startsWith('Details:')));
  const copies = readdirSync(join(dir, UPDATE_COPIES)).filter((n) => n.endsWith('.db'));
  assert.equal(copies.length, 1, 'the copy was still made');

  other.exec('ROLLBACK');
  held = false;

  const opened = run(t, dir);
  t.after(() => opened.db?.close());
  assert.deepEqual(opened.codes, []);
  const notices = opened.lines.filter((l) => l.includes('safety copy'));
  assert.equal(notices.length, 1, 'the notice is printed exactly once');
  const named = NOTICE.exec(notices[0]!)?.[1];
  assert.ok(named && existsSync(named), 'the notice names a file that exists');
  const copy = new DatabaseSync(named, { readOnly: true });
  try { assert.equal(userVersion(copy), OLDER); } finally { copy.close(); }
});


test('openData says nothing for a new folder, and the notice for older data only after the data has opened', (t) => {
  const fresh = tempDir();
  const none: string[] = [];
  openData(fresh, (text) => none.push(text), 'fp-1').close();
  assert.deepEqual(none, []);

  const { dir, file } = olderData();
  const said: { text: string; version: number }[] = [];
  const db = openData(dir, (text) => {
    const peek = new DatabaseSync(file, { readOnly: true });
    try { said.push({ text, version: userVersion(peek) }); } finally { peek.close(); }
  }, 'fp-2');
  t.after(() => db.close());
  assert.equal(said.length, 1, 'the notice is said once');
  assert.match(said[0]!.text, NOTICE);
  assert.equal(said[0]!.version, LATEST_VERSION, 'the data was already opened and brought up to date');
});
