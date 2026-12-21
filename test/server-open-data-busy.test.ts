import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BUSY_MS, BUSY_WORDS, UPDATE_COPIES, migrate, openDataOrStop, userVersion } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';

const STOPPED = 'VibMngr did not start';
const AGAIN = 'start VibMngr again';
const OLDER = LATEST_VERSION - 1;

const tempDir = () => mkdtempSync(join(tmpdir(), 'vibmngr-busy-'));

/** Runs openDataOrStop with console.error and process.exit mocked; returns the exit codes, the printed lines and the opened data. */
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

/** A data folder whose database an earlier VibMngr made: opening it must write. */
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

test('another program holds the data: exit 1, the busy sentence, no Details, nothing changed; then it opens', (t) => {
  assert.ok(OLDER >= 1, 'there is an earlier schema to start from');
  const { dir, file } = olderData();

  // Another program in the middle of a save.
  const other = new DatabaseSync(file);
  let held = false;
  t.after(() => {
    if (held) other.exec('ROLLBACK');
    other.close();
  });
  other.exec('BEGIN IMMEDIATE');
  held = true;

  const started = Date.now();
  const stopped = run(t, dir);
  const waited = Date.now() - started;

  assert.deepEqual(stopped.codes, [1], 'the program ends exactly once, with exit code 1');
  assert.equal(stopped.db, undefined);
  const sentence = `${STOPPED}. ${BUSY_WORDS} Then ${AGAIN}.`;
  assert.equal(stopped.lines.filter((line) => line === sentence).length, 1, `the busy sentence is printed exactly once, got:\n${stopped.lines.join('\n')}`);
  assert.equal(stopped.lines.at(-1), sentence, 'the busy sentence is the last thing said');
  assert.deepEqual(stopped.lines.filter((line) => line.startsWith('Details: ')), [], 'busy has no Details line');
  // Besides the sentence only the safety copy notice may be printed (older data gets a copy before it is opened).
  for (const line of stopped.lines.slice(0, -1)) assert.match(line, /^VibMngr saved a safety copy of your data in /);
  assert.ok(waited >= BUSY_MS - 500, `it waited for the other program before giving up (${waited} ms)`);
  assert.equal(userVersion(other), OLDER, 'the data stays at the version it had');

  other.exec('ROLLBACK');
  held = false;

  const opened = run(t, dir);
  t.after(() => opened.db?.close());
  assert.deepEqual(opened.codes, [], 'with the data free again the program does not end');
  assert.ok(opened.db, 'the same folder opens');
  assert.equal(userVersion(opened.db), LATEST_VERSION);
  assert.equal(userVersion(other), LATEST_VERSION, 'the file itself was brought up to date');
  assert.deepEqual(opened.lines.filter((line) => line.startsWith('Details: ') || line.startsWith(STOPPED)), [], 'no problem is reported');
  // Every start that met older data kept a copy of it first, and each copy is still the older data.
  const copies = readdirSync(join(dir, UPDATE_COPIES)).filter((name) => name.endsWith('.db'));
  assert.ok(copies.length >= 1, 'a safety copy of the older data exists');
  for (const name of copies) {
    const copy = new DatabaseSync(join(dir, UPDATE_COPIES, name), { readOnly: true });
    try { assert.equal(userVersion(copy), OLDER, name); } finally { copy.close(); }
  }
});
