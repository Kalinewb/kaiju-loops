// The daily safety copy says when something changed (a copy made, a failure new or gone), and keeps each failure with
// a code and both wordings (server/daily-copies.ts, GET /api/backups).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { words } from '../shared/words.ts';
import { dailyCopies } from '../server/daily-copies.ts';
import { setup } from './helpers/server.ts';

const PLAIN = words('backup_daily_failed').plain;

/** A data folder where a file stands in the place of the copies' folder, so that a run fails until it is removed. */
function blocked(t: TestContext) {
  t.mock.method(console, 'error', () => {});
  const s = setup(); t.after(s.close);
  const folder = join(s.dir, 'daily-copies');
  writeFileSync(folder, 'a file where the folder should be');
  return { s, folder };
}

test('changed is called for a new failure and for a copy that works again, not for the same again or nothing to do', async (t) => {
  const { s, folder } = blocked(t);
  let calls = 0;
  const copies = dailyCopies({ db: s.db, dataDir: s.dir, changed: () => { calls++; } });
  await copies.run();
  assert.equal(calls, 1, 'the failure appeared');
  await copies.run();
  assert.equal(calls, 1, 'the same failure again');
  rmSync(folder);
  await copies.run();
  assert.equal(calls, 2, 'a copy was made');
  assert.equal(copies.lastFailure(), null);
  await copies.run();
  assert.equal(calls, 2, 'nothing to do');
});

test('a run with nothing to do and no failure says nothing', async (t) => {
  const s = setup(); t.after(s.close);
  await s.copies.run();
  let calls = 0;
  const copies = dailyCopies({ db: s.db, dataDir: s.dir, changed: () => { calls++; } });
  await copies.run();
  assert.equal(calls, 0);
});

test('a callback that throws leaves the copy made, and later runs go on', async (t) => {
  t.mock.method(console, 'error', () => {});
  const s = setup(); t.after(s.close);
  let calls = 0;
  let at = Date.now();
  const copies = dailyCopies({ db: s.db, dataDir: s.dir, now: () => at, changed: () => { calls++; throw new Error('nobody listens'); } });
  await copies.run();
  assert.equal(copies.list().length, 1);
  assert.equal(copies.lastFailure(), null);
  at += 48 * 3600_000;
  await copies.run();
  assert.equal(copies.list().length, 2);
  assert.equal(calls, 2);
});

test('a failure found by reading the list is still told by the next run, and so is its end', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read any folder');
  t.mock.method(console, 'error', () => {});
  const s = setup();
  const folder = join(s.dir, 'daily-copies');
  mkdirSync(folder);
  chmodSync(folder, 0o000);
  t.after(() => { chmodSync(folder, 0o700); s.close(); });
  let calls = 0;
  const copies = dailyCopies({ db: s.db, dataDir: s.dir, changed: () => { calls++; } });
  copies.list();
  const failure = copies.lastFailure()!;
  assert.equal(failure.code, 'backup_daily_unreadable');
  assert.equal(failure.plain, PLAIN);
  assert.match(failure.tech, /could not be read.*EACCES/);
  await copies.run();
  assert.equal(calls, 1);
  chmodSync(folder, 0o700);
  copies.list();
  await copies.run();
  assert.equal(calls, 2);
});

test('GET /api/backups gives the sentence and the full form while there is a failure, and no extra field after', async (t) => {
  const { s, folder } = blocked(t);
  await s.login();
  await s.copies.run();
  const failed = (await s.call('GET', '/api/backups')).json;
  assert.equal(failed.last_error, PLAIN);
  assert.equal(failed.last_failure.code, 'backup_daily_failed');
  assert.equal(failed.last_failure.plain, PLAIN);
  assert.match(failed.last_failure.tech, /^daily safety copy failed: .*\(.+\)$/);
  assert.ok(failed.last_failure.tech.includes(folder), 'the technical wording holds the system message');
  assert.ok(!failed.last_failure.plain.includes(s.dir) && !/[\\/]/.test(failed.last_failure.plain), 'the plain wording holds no path');
  rmSync(folder);
  await s.copies.run();
  const well = (await s.call('GET', '/api/backups')).json;
  assert.equal(well.last_error, null);
  assert.equal('last_failure' in well, false);
});
