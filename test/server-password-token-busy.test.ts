// Two answers of the guard: a password changed with a token signs nobody in, and busy data is said plainly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { BUSY_WORDS } from '../server/db.ts';
import { PASSWORD, setup } from './helpers/server.ts';

test('a password changed with a full token answers without a login cookie, and no login is made', async (t) => {
  const s = setup(); t.after(s.close);
  const token = await s.makeToken('full');
  const next = 'another long password';
  const r = await s.withToken(token, 'POST', '/api/auth/change-password', { current: PASSWORD, next });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('set-cookie'), null);
  // A new password ends every login, so any session left now would be one made for the token.
  assert.equal((s.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n, 0);
  assert.ok(s.auth.check(next), 'the password was changed');
});

test('a write while another program holds the data answers 503 in plain words', async (t) => {
  const s = setup();
  const other = new DatabaseSync(s.db.location()!);
  t.after(() => {
    if (other.isTransaction) other.exec('ROLLBACK');
    other.close();
    s.close();
  });
  await s.login();
  s.db.exec('PRAGMA busy_timeout = 20'); // do not wait the full time for the other program
  other.exec('BEGIN EXCLUSIVE');
  const r = await s.call('POST', '/api/tokens', { name: 'while busy', scope: 'read' });
  assert.equal(r.status, 503);
  assert.deepEqual(r.json, { error: BUSY_WORDS });
});
