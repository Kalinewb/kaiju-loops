// A clock that was set back must not get the newest copy from before an update removed as if it were the oldest.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { keepCopyBeforeUpdate, migrate, UPDATE_COPIES, userVersion } from '../server/db.ts';
import { LATEST_VERSION } from '../server/migrations/index.ts';
import { removeOldUpdateCopies } from '../server/old-update-copies.ts';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-clock-copies-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The name of a copy made at `time`. */
const named = (time: number) => `vibmngr-${new Date(time).toISOString().replace(/[:.]/g, '-')}.db`;
/** `count` copies a day apart, the first one day after `from`, oldest first. */
const after = (from: number, count: number) => Array.from({ length: count }, (_, i) => named(from + (i + 1) * DAY));

/** Fakes copies of this data version: the header is all the clearing reads. */
function put(dir: string, names: string[], version = 7): void {
  const header = Buffer.alloc(100);
  header.write('SQLite format 3\0');
  header.writeUInt32BE(version, 60);
  mkdirSync(join(dir, UPDATE_COPIES), { recursive: true });
  for (const name of names) writeFileSync(join(dir, UPDATE_COPIES, name), header);
}

const left = (dir: string) => readdirSync(join(dir, UPDATE_COPIES)).sort();

test('the copy dated before now stays beside the 9 newest of those dated later', (t) => {
  const dir = folder(t);
  const later = after(NOW, 12);
  put(dir, [named(NOW - 1), ...later]);
  removeOldUpdateCopies(dir, NOW);
  assert.deepEqual(left(dir), [named(NOW - 1), ...later.slice(3)]);
});

test('a copy dated exactly now is not later; one a millisecond after now is', (t) => {
  const dir = folder(t);
  // With nine copies dated later still, there is room for only one of those two.
  const later = after(NOW, 9);
  put(dir, [named(NOW), named(NOW + 1), ...later]);
  removeOldUpdateCopies(dir, NOW);
  assert.deepEqual(left(dir), [named(NOW), ...later].sort());

  const other = folder(t);
  const earlier = after(NOW - 20 * DAY, 10);
  put(other, [named(NOW + 1), ...earlier]);
  removeOldUpdateCopies(other, NOW);
  assert.deepEqual(left(other), earlier, 'the one a millisecond ahead ranks after ten older ones');
});

test('with no copy dated later the 10 newest stay', (t) => {
  const dir = folder(t);
  const all = after(NOW - 30 * DAY, 13);
  put(dir, all);
  removeOldUpdateCopies(dir, NOW);
  assert.deepEqual(left(dir), all.slice(3));
});

test('the newest copy of an earlier data version stays, also when all of that version are dated later', (t) => {
  const dir = folder(t);
  const earlierVersion = after(NOW, 3);
  const current = after(NOW - 30 * DAY, 11);
  put(dir, earlierVersion, 6);
  put(dir, current);
  removeOldUpdateCopies(dir, NOW);
  assert.deepEqual(left(dir), [...current.slice(1), earlierVersion[2]!].sort());
});

test('the copy made now stays when the folder holds later-dated ones, and clearing again removes nothing', (t) => {
  const dir = folder(t);
  const db = new DatabaseSync(join(dir, 'vibmngr.db'));
  t.after(() => db.close());
  migrate(db);
  db.exec('CREATE TABLE kept (n INTEGER)');
  db.exec('INSERT INTO kept VALUES (42)');
  // Of the same data version, so that only the order can save the real copy.
  put(dir, after(Date.now() + 365 * DAY, 12), LATEST_VERSION);
  const made = keepCopyBeforeUpdate(dir, 'new code');
  assert.ok(made);

  removeOldUpdateCopies(dir);

  const kept = left(dir);
  assert.equal(kept.length, 10);
  const copy = new DatabaseSync(made, { readOnly: true });
  try {
    assert.equal(userVersion(copy), LATEST_VERSION);
    assert.equal((copy.prepare('SELECT n FROM kept').get() as { n: number }).n, 42);
  } finally { copy.close(); }

  removeOldUpdateCopies(dir);
  assert.deepEqual(left(dir), kept);
});
