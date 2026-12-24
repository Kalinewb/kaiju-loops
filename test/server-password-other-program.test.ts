// The set-password command is another program: a login or a password change that was checked against the old password
// writes nothing once the command has saved a new one, and the command does not hold the data while it works.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openData } from '../server/db.ts';
import { Auth } from '../server/auth.ts';
import { words } from '../shared/words.ts';
import { PASSWORD, setup } from './helpers/server.ts';

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cli.ts');
const NEXT = 'another long password';
const OTHER = 'set by the other program';
const WRONG = 'not the password at all';

type Server = ReturnType<typeof setup>;

/**
 * Lets another program save OTHER, which ends all logins, right after the server's `nth` slow hash from now on.
 * Returns how to ask whether it did.
 */
function otherProgramActs(t: TestContext, s: Server, nth = 1): () => boolean {
  const other = new DatabaseSync(s.db.location()!);
  const real = crypto.scryptSync;
  let left = nth;
  let acted = false;
  crypto.scryptSync = ((...args: Parameters<typeof real>) => {
    const hash = real(...args);
    if (--left === 0) {
      new Auth(other).setPassword(OTHER);
      acted = true;
    }
    return hash;
  }) as typeof real;
  syncBuiltinESMExports();
  t.after(() => { crypto.scryptSync = real; syncBuiltinESMExports(); other.close(); });
  return () => acted;
}

const logins = (s: Server) => (s.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n;

function assertOtherPasswordStays(s: Server) {
  assert.ok(s.auth.check(OTHER), "the other program's password stays");
  assert.ok(!s.auth.check(NEXT), 'the new password was not stored');
  assert.ok(!s.auth.check(PASSWORD), 'the old password is gone');
  assert.equal(logins(s), 0, 'no login is left');
}

test('a login with the old password during which the password is changed is refused and counted', async (t) => {
  const s = setup(); t.after(s.close);
  const tryLogin = (password: string) => s.call('POST', '/api/auth/login', { password });
  for (let i = 0; i < 4; i++) assert.equal((await tryLogin(WRONG)).status, 401);
  const acted = otherProgramActs(t, s);
  const r = await tryLogin(PASSWORD);
  assert.ok(acted());
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { error: 'Wrong password.', code: 'login_wrong_password', tech: words('login_wrong_password').tech });
  assert.equal(r.headers.get('set-cookie'), null);
  assertOtherPasswordStays(s);
  assert.equal((await tryLogin(OTHER)).status, 429, 'it was the fifth wrong try, so the count was not cleared');
});

// The other program can save while the current password is checked, or while the new one is being made ready.
for (const [nth, when] of [[1, 'the current password is checked'], [2, 'the new password is made ready']] as const) {
  for (const who of ['a browser', 'a full token'] as const) {
    test(`change-password by ${who} saves nothing when another password is saved while ${when}`, async (t) => {
      const s = setup(); t.after(s.close);
      const token = who === 'a full token' ? await s.makeToken('full') : '';
      if (!token) await s.login();
      const change = (current: string) => token
        ? s.withToken(token, 'POST', '/api/auth/change-password', { current, next: NEXT })
        : s.call('POST', '/api/auth/change-password', { current, next: NEXT });
      for (let i = 0; i < 4; i++) assert.equal((await change(WRONG)).status, 401);
      const acted = otherProgramActs(t, s, nth);
      const r = await change(PASSWORD);
      assert.ok(acted());
      assert.equal(r.status, 401);
      assert.deepEqual(r.json, { error: 'Your current password is wrong.', code: 'password_current_wrong', tech: words('password_current_wrong').tech });
      assert.equal(r.headers.get('set-cookie'), null);
      assertOtherPasswordStays(s);
      // It was the fifth wrong try, so the count was not cleared. A browser's login ended, so it is asked to log in.
      assert.equal((await change(OTHER)).status, token ? 429 : 401);
    });
  }
}

test('without another program, login and change-password work as before', async (t) => {
  const s = setup(); t.after(s.close);
  const first = await s.login();
  assert.equal(first.status, 200);
  assert.ok(first.headers.get('set-cookie'));
  const changed = await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: NEXT });
  assert.equal(changed.status, 200);
  assert.ok(changed.headers.get('set-cookie'));
  assert.equal((await s.call('GET', '/api/whoami')).status, 200);
  const token = await s.makeToken('full');
  assert.equal((await s.withToken(token, 'POST', '/api/auth/change-password', { current: NEXT, next: OTHER })).status, 200);
  assert.equal((await s.call('POST', '/api/auth/login', { password: OTHER })).status, 200);
});

/** A new data folder, and one look into its data. */
function newData(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-other-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  openData(dir, () => {}).close();
  const look = <T>(fn: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(dir, 'vibmngr.db'));
    try { return fn(db); } finally { db.close(); }
  };
  return { dir, look };
}

function setPasswordCommand(dir: string, password: string, nodeArgs: string[] = []) {
  const env = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: password };
  const r = spawnSync(process.execPath, [...nodeArgs, CLI, 'set-password'], { env, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test('another connection can write while the set-password command makes its hash', (t) => {
  const { dir, look } = newData(t);
  // Loaded before the command: each slow hash first tries to take the data for writing, without waiting.
  const probe = join(dir, 'probe.mjs');
  writeFileSync(probe, `
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
const real = crypto.scryptSync;
crypto.scryptSync = (...args) => {
  const db = new DatabaseSync(${JSON.stringify(join(dir, 'vibmngr.db'))});
  let found = 'free';
  try { db.exec('PRAGMA busy_timeout = 0'); db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); }
  catch (e) { found = 'held: ' + e.message; }
  finally { db.close(); }
  console.log('data while hashing: ' + found);
  return real(...args);
};
syncBuiltinESMExports();
`);
  const r = setPasswordCommand(dir, NEXT, ['--import', pathToFileURL(probe).href]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.out.match(/data while hashing: .*/g), ['data while hashing: free'], r.out);
  look((db) => assert.ok(new Auth(db).check(NEXT)));
});

test('a first password from the command records the sample choice together with it, or neither', (t) => {
  const { dir, look } = newData(t);
  const stored = () => look((db) => ({
    password: new Auth(db).hasPassword(),
    choice: !!db.prepare("SELECT 1 FROM settings WHERE key='sample_first_start'").get(),
  }));
  // Permanent, so that it also acts inside the command, which is another program.
  look((db) => db.exec(`CREATE TRIGGER fail_choice BEFORE INSERT ON settings WHEN NEW.key='sample_first_start'
    BEGIN SELECT RAISE(ABORT, 'forced'); END`));
  const failed = setPasswordCommand(dir, NEXT);
  assert.equal(failed.code, 1, failed.out);
  assert.ok(failed.out.includes('No password was saved'), failed.out);
  assert.deepEqual(stored(), { password: false, choice: false });
  look((db) => db.exec('DROP TRIGGER fail_choice'));
  const saved = setPasswordCommand(dir, NEXT);
  assert.equal(saved.code, 0, saved.out);
  assert.deepEqual(stored(), { password: true, choice: true });
});
