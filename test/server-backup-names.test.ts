// A new safety copy never takes the place of a file that is already there, and a half-made daily copy is not a copy.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { COPY_FOLDER, safetyCopy } from '../server/backup.ts';
import { dailyCopies } from '../server/daily-copies.ts';
import { openDb } from '../server/db.ts';
import { setup } from './helpers/server.ts';

/** Stops the clock, so the name the next copy would choose is known, and puts a file there under that name. */
function plant(t: TestContext, suffix: string) {
  const s = setup(); t.after(s.close);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20, 12, 0, 0, 123) });
  const dir = join(s.dir, COPY_FOLDER);
  mkdirSync(dir, { recursive: true });
  const name = 'vibmngr-2026-12-20T12-00-00-123Z.db';
  const earlier = join(dir, `${name}${suffix}`);
  writeFileSync(earlier, 'an earlier file');
  return { s, name, earlier };
}

for (const [what, suffix] of [['a copy', ''], ['an unfinished copy', '.incomplete']]) {
  test(`a safety copy never replaces ${what} that already has its name`, (t) => {
    const { s, name, earlier } = plant(t, suffix);
    const made = safetyCopy(s.db, s.dir);
    assert.notEqual(basename(made), name);
    assert.equal(readFileSync(earlier, 'utf8'), 'an earlier file');
    const copy = openDb(made);
    copy.close();
  });
}

test('a half-made daily copy is not listed, and does not stand for that day\'s copy', async (t) => {
  const s = setup(); t.after(s.close);
  const now = new Date(2026, 11, 20, 12).getTime();
  const copies = dailyCopies({ db: s.db, dataDir: s.dir, now: () => now });
  mkdirSync(copies.dir, { recursive: true });
  const half = join(copies.dir, 'vibmngr-2026-12-20.db.incomplete');
  writeFileSync(half, 'half made');
  // Written just before "now": were it counted, no other copy would be due.
  utimesSync(half, new Date(now - 1000), new Date(now - 1000));
  assert.deepEqual(copies.list(), []);
  await copies.run();
  assert.equal(copies.lastError(), null);
  assert.deepEqual(copies.list().map((c) => c.day), ['2026-12-20']);
  assert.equal(readFileSync(half, 'utf8'), 'half made');
});
