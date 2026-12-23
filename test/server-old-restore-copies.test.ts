// Copies kept before one was put back are limited to the ten newest (server/old-restore-copies.ts). A copy the owner
// asked for, a daily copy and anything VibMngr did not make stay.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COPY_FOLDER, listSafetyCopies, safetyCopy } from '../server/backup.ts';
import { putCopyBack } from '../server/copy-back.ts';
import { engineContext } from '../server/engine/context.ts';
import { HttpError } from '../server/http/errors.ts';
import { removeOldRestoreCopies } from '../server/old-restore-copies.ts';
import { setup } from './helpers/server.ts';

/** The name of the copy kept before a restore on day `day` of January 2020. */
const restore = (day: number) => `vibmngr-2020-01-${String(day).padStart(2, '0')}T00-00-00-000Z-before-restore.db`;
const days = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => restore(from + i));

/** Writes a file that was last changed on day `day` of January 2020. */
function put(path: string, day: number): string {
  writeFileSync(path, 'logins');
  const then = new Date(Date.UTC(2020, 0, day));
  utimesSync(path, then, then);
  return path;
}

function folder(t: TestContext) {
  const s = setup();
  t.after(s.close);
  const dir = join(s.dir, COPY_FOLDER);
  mkdirSync(dir, { recursive: true });
  return { ...s, copies: dir };
}

function start(t: TestContext) {
  const s = folder(t);
  return { ...s, ctx: engineContext({ db: s.db, dataDir: s.dir, publish: () => {} }) };
}

const present = (dir: string, names: string[]) => names.filter((n) => existsSync(join(dir, n)));
const kept = (dataDir: string) => listSafetyCopies(dataDir).filter((c) => c.why === 'restore').map((c) => c.name);

test('the two oldest of twelve go, and the copies asked for and the daily one stay; ten all stay', (t) => {
  const s = folder(t);
  days(1, 10).forEach((name, i) => put(join(s.copies, name), i + 1));
  removeOldRestoreCopies(s.dir, []);
  assert.deepEqual(present(s.copies, days(1, 10)), days(1, 10));

  days(11, 12).forEach((name, i) => put(join(s.copies, name), 11 + i));
  // Older than every copy kept before a restore.
  const asked = [1, 2, 3].map((i) => put(join(s.copies, `vibmngr-2019-01-0${i}T00-00-00-000Z.db`), 1));
  mkdirSync(join(s.dir, 'daily-copies'), { recursive: true });
  const daily = put(join(s.dir, 'daily-copies', 'vibmngr-2019-01-01.db'), 1);

  removeOldRestoreCopies(s.dir, []);

  assert.deepEqual(present(s.copies, days(1, 12)), days(3, 12));
  for (const path of [...asked, daily]) assert.ok(existsSync(path), path);
});

test('a copy that is named to be kept stays although it is the oldest', (t) => {
  const s = folder(t);
  days(1, 12).forEach((name, i) => put(join(s.copies, name), i + 1));
  removeOldRestoreCopies(s.dir, [restore(1)]);
  assert.deepEqual(present(s.copies, days(1, 12)), [restore(1), ...days(3, 12)]);
});

test('a link, a folder, an unfinished file and a file VibMngr does not make stay', (t) => {
  const s = folder(t);
  days(11, 22).forEach((name, i) => put(join(s.copies, name), 11 + i));
  const target = put(join(s.dir, 'target.db'), 1);
  const link = restore(1);
  symlinkSync(target, join(s.copies, link));
  const sub = restore(2);
  mkdirSync(join(s.copies, sub));
  const others = [
    `${restore(3)}.incomplete`, `${restore(3)}.incomplete-journal`,
    restore(4).replace('before-restore', 'before-restores'), restore(5).replace('.db', '-mine.db'), 'vibmngr-before-restore.db',
  ];
  for (const name of others) put(join(s.copies, name), 1);

  removeOldRestoreCopies(s.dir, []);

  assert.deepEqual(present(s.copies, days(11, 22)), days(13, 22));
  assert.deepEqual(present(s.copies, [link, sub, ...others]), [link, sub, ...others]);
  assert.ok(existsSync(target));
});

test('twelve restores in a row keep the copy asked for, stay limited, and the last one can be undone', (t) => {
  const s = start(t);
  const asked = safetyCopy(s.db, s.dir);
  let file = asked;
  let last = '';
  for (let i = 0; i < 12; i++) {
    last = putCopyBack(s.ctx, file).kept;
    file = join(s.copies, last);
  }
  assert.ok(existsSync(asked));
  assert.equal(kept(s.dir).length, 10);
  assert.ok(kept(s.dir).includes(last));
  assert.doesNotThrow(() => putCopyBack(s.ctx, file));
});

test('the oldest copy can be put back while ten newer ones are there, and it stays, as does the new one', (t) => {
  const s = start(t);
  const oldest = safetyCopy(s.db, s.dir, 'restore');
  utimesSync(oldest, new Date(Date.UTC(2019, 0, 1)), new Date(Date.UTC(2019, 0, 1)));
  // Dated later than now, as after the computer's clock was set back: the copy made now counts as older than these.
  const later = Array.from({ length: 10 }, (_, i) => {
    const path = safetyCopy(s.db, s.dir, 'restore');
    const then = new Date(Date.now() + (i + 1) * 86_400_000);
    utimesSync(path, then, then);
    return basename(path);
  });

  const done = putCopyBack(s.ctx, oldest);

  assert.ok(existsSync(oldest));
  assert.deepEqual(present(s.copies, [done.kept, ...later]), [done.kept, ...later]);
});

test('a refused or failed restore removes nothing', (t) => {
  const s = start(t);
  const broken = safetyCopy(s.db, s.dir);
  const copy = new DatabaseSync(broken);
  copy.exec("PRAGMA foreign_keys = OFF; INSERT INTO task_deps (task_id, dep_id) VALUES ('no','none')");
  copy.close();
  const damaged = put(join(s.dir, 'damaged.db'), 1);
  days(1, 12).forEach((name, i) => put(join(s.copies, name), i + 1));
  t.mock.method(console, 'error', () => {});

  for (const [file, code] of [[damaged, 'copy_back_damaged'], [broken, 'copy_back_failed']] as const) {
    assert.throws(() => putCopyBack(s.ctx, file), (e: unknown) => e instanceof HttpError && (e.extra as { code: string }).code === code);
    assert.deepEqual(present(s.copies, days(1, 12)), days(1, 12));
  }
});

test('a copy that cannot be removed is logged, and the others are still tried', { skip: process.getuid?.() === 0 }, (t) => {
  const s = folder(t);
  days(1, 12).forEach((name, i) => put(join(s.copies, name), i + 1));
  const logged = t.mock.method(console, 'error', () => {});
  chmodSync(s.copies, 0o500);
  try {
    assert.doesNotThrow(() => removeOldRestoreCopies(s.dir, []));
  } finally {
    chmodSync(s.copies, 0o700);
  }
  assert.equal(logged.mock.callCount(), 2);
  assert.deepEqual(present(s.copies, days(1, 12)), days(1, 12));
});
