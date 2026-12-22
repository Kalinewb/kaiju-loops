import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const PLAIN = words('backup_daily_failed').plain;

/** A server whose daily-copies folder exists and may not be read. */
function unreadable(t: TestContext) {
  t.mock.method(console, 'error', () => {});
  const s = setup();
  const folder = join(s.dir, 'daily-copies');
  mkdirSync(folder);
  chmodSync(folder, 0o000);
  t.after(() => { chmodSync(folder, 0o700); s.close(); });
  return { s, folder };
}

test('an unreadable daily-copies folder: the list is empty and the last error says so in plain words', (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read any folder');
  const { s } = unreadable(t);
  assert.deepEqual(s.copies.list(), []);
  assert.equal(s.copies.lastError(), PLAIN);
});

test('GET /api/backups still answers while the folder cannot be read', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read any folder');
  const { s } = unreadable(t);
  await s.login();
  const r = await s.call('GET', '/api/backups');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.daily, []);
  assert.equal(r.json.last_error, PLAIN);
});

test('once the folder can be read again, a copy is made and listed, and the error is gone', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read any folder');
  const { s, folder } = unreadable(t);
  await s.login();
  assert.equal((await s.call('GET', '/api/backups')).json.last_error, PLAIN);
  chmodSync(folder, 0o700);
  await s.copies.run();
  const r = await s.call('GET', '/api/backups');
  assert.equal(r.status, 200);
  assert.equal(r.json.daily.length, 1);
  assert.equal(r.json.last_error, null);
});
