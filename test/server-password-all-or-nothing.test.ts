// Changing the password is all or nothing: a failure in between leaves the old password and every login as they were.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { BUSY_WORDS } from '../server/db.ts';
import { PASSWORD, setup } from './helpers/server.ts';

const NEXT = 'another long password';
type Server = ReturnType<typeof setup>;

/** A logged-in server with a second login elsewhere. Returns that one's cookie too. */
async function twoLogins(t: TestContext) {
  const s = setup(); t.after(s.close);
  t.mock.method(console, 'error', () => {}); // the forced failures are logged by the server
  const other = `vibmngr_session=${s.auth.createSession().token}`;
  const first = await s.login();
  assert.equal(first.status, 200);
  const own = first.headers.get('set-cookie')!.split(';')[0];
  return { s, own, other };
}

/** Whether this cookie is still a login. */
const loggedIn = async (s: Server, cookie: string) => (await s.read(await s.raw('/api/whoami', { headers: { cookie } }))).status === 200;

/** Makes one kind of write to the logins fail, as a fault between two writes would. */
const failOn = (s: Server, when: 'DELETE' | 'INSERT') =>
  s.db.exec(`CREATE TEMP TRIGGER fail_${when} BEFORE ${when} ON sessions BEGIN SELECT RAISE(ABORT, 'forced'); END`);

async function assertNothingChanged(s: Server, ...cookies: string[]) {
  assert.ok(s.auth.check(PASSWORD), 'the old password still works');
  assert.ok(!s.auth.check(NEXT), 'the new password was not stored');
  for (const cookie of cookies) assert.ok(await loggedIn(s, cookie), 'the login is still valid');
}

const change = { current: PASSWORD, next: NEXT };

for (const [when, what] of [['DELETE', 'ending the old logins'], ['INSERT', 'making the new login']] as const) {
  test(`a failure when ${what} leaves the password and the logins as they were`, async (t) => {
    const { s, own, other } = await twoLogins(t);
    failOn(s, when);
    const r = await s.call('POST', '/api/auth/change-password', change);
    assert.equal(r.status, 500);
    assert.equal(r.headers.get('set-cookie'), null);
    await assertNothingChanged(s, own, other);
    s.db.exec(`DROP TRIGGER fail_${when}`); // logging in makes a login too
    assert.equal((await s.call('POST', '/api/auth/login', { password: NEXT })).status, 401);
    assert.equal((await s.call('POST', '/api/auth/login', { password: PASSWORD })).status, 200);
  });
}

test('a failure when the old logins are ended leaves all as it was also for a full token', async (t) => {
  const { s, own, other } = await twoLogins(t);
  const token = await s.makeToken('full');
  failOn(s, 'DELETE');
  const r = await s.withToken(token, 'POST', '/api/auth/change-password', change);
  assert.equal(r.status, 500);
  assert.equal(r.headers.get('set-cookie'), null);
  await assertNothingChanged(s, own, other);
});

test('data held by another program answers 503, and the same request succeeds once it lets go', async (t) => {
  const s = setup();
  const holder = new DatabaseSync(s.db.location()!);
  t.after(() => {
    if (holder.isTransaction) holder.exec('ROLLBACK');
    holder.close();
    s.close();
  });
  await s.login();
  s.db.exec('PRAGMA busy_timeout = 20'); // do not wait the full time for the other program
  holder.exec('BEGIN EXCLUSIVE');
  const busy = await s.call('POST', '/api/auth/change-password', change);
  assert.equal(busy.status, 503);
  assert.deepEqual(busy.json, { error: BUSY_WORDS });
  assert.equal(busy.headers.get('set-cookie'), null);
  holder.exec('ROLLBACK');
  assert.equal((await s.call('POST', '/api/auth/change-password', change)).status, 200);
  assert.ok(s.auth.check(NEXT));
});

test('a change that succeeds ends every other login and the old cookie, and the new cookie works', async (t) => {
  const { s, own, other } = await twoLogins(t);
  const r = await s.call('POST', '/api/auth/change-password', change);
  assert.equal(r.status, 200);
  const fresh = r.headers.get('set-cookie')!.split(';')[0];
  assert.ok(await loggedIn(s, fresh));
  assert.ok(!await loggedIn(s, own));
  assert.ok(!await loggedIn(s, other));
  assert.ok(s.auth.check(NEXT));
  assert.ok(!s.auth.check(PASSWORD));
});

test('setting the password directly is all or nothing too', (t) => {
  const s = setup(); t.after(s.close);
  const { token } = s.auth.createSession();
  failOn(s, 'DELETE');
  assert.throws(() => s.auth.setPassword(NEXT), /forced/);
  assert.ok(s.auth.check(PASSWORD));
  assert.ok(!s.auth.check(NEXT));
  assert.ok(s.auth.validSession(token));
});
