// Stored data keeps its references, and the safety copies survive a clock that changed and a disk that fills up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { dailyCopies } from '../server/daily-copies.ts';
import { COPY_FOLDER, safetyCopy } from '../server/backup.ts';
import { words } from '../shared/words.ts';

const HOUR = 3600_000;
const MINUTE = 60_000;

/** A data folder that is removed after the test, with an open database in it. */
function data(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-safety-'));
  const db = openDb(join(dir, 'vibmngr.db'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db };
}

/** A copy file in `folder`, written `age` milliseconds before `now` (a negative age is in the future). */
function copyAged(folder: string, name: string, now: number, age: number) {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, 'an earlier copy');
  utimesSync(path, new Date(now - age), new Date(now - age));
  return path;
}

/** A database whose copy stops half way, as on a full disk: it writes the file (and `extra` ones), then throws. */
function fillsTheDisk(extra: string[] = []) {
  const written: string[] = [];
  const db = {
    prepare: () => ({
      run: (path: string) => {
        for (const suffix of ['', ...extra]) { writeFileSync(path + suffix, 'half'); written.push(path + suffix); }
        throw new Error('database or disk is full');
      },
    }),
  } as unknown as DatabaseSync;
  return { db, written };
}

// node:sqlite switches enforcement on by itself, so deleting the PRAGMA line in openDb does not turn this red.
// Changing it to OFF does.
test('references are enforced on a data file, also after closing and opening it again', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-safety-'));
  const file = join(dir, 'vibmngr.db');
  let db = openDb(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  const check = (n: number) => {
    assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
    assert.throws(() => db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES (?, 'no-such-project', 1, 'Lost', 0, 0, 0)").run(`t${n}`), /FOREIGN KEY/);
    db.prepare("INSERT INTO people (id, project_id, template, name) VALUES (?, 'p1', 'engineer', 'Ada')").run(`pe${n}`);
    db.prepare("INSERT INTO model_runs (id, person_id, role, started_at) VALUES (?, ?, 'engineer', 0)").run(`r${n}`, `pe${n}`);
    db.prepare('DELETE FROM people WHERE id = ?').run(`pe${n}`);
    const run = db.prepare('SELECT person_id FROM model_runs WHERE id = ?').get(`r${n}`) as { person_id: string | null } | undefined;
    assert.ok(run, 'the record of the run stays');
    assert.equal(run.person_id, null);
  };

  db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1', 'N', 'Notes', 0)").run();
  check(1);
  db.close();
  db = openDb(file);
  check(2);
});

for (const [age, what, made] of [
  [-48 * HOUR, 'a copy dated two days in the future does not stop today\'s copy', true],
  [19 * HOUR + 59 * MINUTE, 'a copy 19 h 59 min old stops a new one', false],
  [20 * HOUR + MINUTE, 'a copy just over 20 h old does not stop a new one', true],
] as const) {
  test(what, async (t) => {
    const s = data(t);
    const now = Date.now();
    const copies = dailyCopies({ db: s.db, dataDir: s.dir, now: () => now });
    copyAged(copies.dir, 'vibmngr-2026-01-01.db', now, age);
    await copies.run();
    assert.equal(copies.lastError(), null);
    assert.equal(copies.list().length, made ? 2 : 1);
  });
}

test('a daily copy that fails half way leaves nothing, and the older copy stays', async (t) => {
  const s = data(t);
  t.mock.method(console, 'error', () => {});
  const full = fillsTheDisk(['-journal']);
  const now = Date.now();
  const copies = dailyCopies({ db: full.db, dataDir: s.dir, now: () => now });
  copyAged(copies.dir, 'vibmngr-2026-01-01.db', now, 72 * HOUR);
  await copies.run();
  assert.equal(full.written.length, 2, 'the copy was tried');
  assert.deepEqual(readdirSync(copies.dir), ['vibmngr-2026-01-01.db']);
  assert.equal(copies.lastError(), words('backup_daily_failed').plain);
});

test('the first run removes left reading files and nothing else', async (t) => {
  const s = data(t);
  const copies = dailyCopies({ db: s.db, dataDir: s.dir });
  mkdirSync(copies.dir, { recursive: true });
  const left = `.reading-${randomUUID()}.db`;
  const folder = `.reading-${randomUUID()}.db`;
  for (const name of [left, `${left}-journal`, '.reading-mine.db']) writeFileSync(join(copies.dir, name), 'x');
  mkdirSync(join(copies.dir, folder));
  await copies.run();
  assert.ok(!existsSync(join(copies.dir, left)));
  assert.ok(!existsSync(join(copies.dir, `${left}-journal`)));
  assert.ok(existsSync(join(copies.dir, '.reading-mine.db')));
  assert.ok(existsSync(join(copies.dir, folder)));
});

test('a copy on request that fails half way leaves nothing, and the earlier copy stays', (t) => {
  const s = data(t);
  t.mock.method(console, 'error', () => {});
  const first = safetyCopy(s.db, s.dir);
  const full = fillsTheDisk();
  assert.throws(() => safetyCopy(full.db, s.dir), (e: any) => e.status === 500);
  assert.equal(full.written.length, 1, 'the copy was tried');
  assert.deepEqual(readdirSync(join(s.dir, COPY_FOLDER)).map((n) => join(s.dir, COPY_FOLDER, n)), [first]);
});
