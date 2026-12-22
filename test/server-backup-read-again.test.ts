import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const PLAIN = words('backup_daily_failed').plain;

/** A server with an empty daily-copies folder; the test sets its mode, and it is opened again afterwards. */
function server(t: TestContext) {
  t.mock.method(console, 'error', () => {});
  const s = setup();
  const folder = join(s.dir, 'daily-copies');
  mkdirSync(folder);
  t.after(() => { chmodSync(folder, 0o700); s.close(); });
  return { s, folder };
}

test('the read error goes away as soon as the folder can be read again, without a new copy', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read any folder');
  const { s, folder } = server(t);
  await s.login();
  await s.copies.run();
  chmodSync(folder, 0o000);
  await s.copies.run();
  assert.equal((await s.call('GET', '/api/backups')).json.last_error, PLAIN);
  chmodSync(folder, 0o700);
  const r = await s.call('GET', '/api/backups');
  assert.equal(r.json.daily.length, 1);
  assert.equal(r.json.last_error, null);
});

test('no copy is made while the folder cannot be read', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can read any folder');
  const { s, folder } = server(t);
  await s.copies.run();
  chmodSync(folder, 0o300);
  await s.copies.run();
  await s.copies.run();
  chmodSync(folder, 0o700);
  assert.equal(readdirSync(folder).length, 1);
});

test('a copy that failed stays reported after reading, until a new copy is made', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can write any folder');
  const { s, folder } = server(t);
  await s.login();
  chmodSync(folder, 0o500);
  await s.copies.run();
  assert.equal((await s.call('GET', '/api/backups')).json.last_error, PLAIN);
  assert.equal((await s.call('GET', '/api/backups')).json.last_error, PLAIN);
  chmodSync(folder, 0o700);
  await s.copies.run();
  const r = await s.call('GET', '/api/backups');
  assert.equal(r.json.daily.length, 1);
  assert.equal(r.json.last_error, null);
});
