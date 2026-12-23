// The shortest password taken is exactly 12 characters: 12 are saved and 11 are refused, by the stored rule, by the
// set-password command and by the change-password address. The passwords are written out in full and the number 12 is
// written here, not taken from the product, so that a changed number is noticed too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openData } from '../server/db.ts';
import { Auth } from '../server/auth.ts';
import { PASSWORD, setup } from './helpers/server.ts';

const TWELVE = 'twelve-chars';
const ELEVEN = 'eleven-char';
const REFUSAL = /at least 12 characters/;

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cli.ts');

type Server = ReturnType<typeof setup>;

const loginStatus = async (s: Server, password: string) => (await s.call('POST', '/api/auth/login', { password })).status;

test('the made-up passwords are 12 and 11 characters long', () => {
  assert.equal(TWELVE.length, 12);
  assert.equal(ELEVEN.length, 11);
});

test('a password of 12 characters is saved and logs in', async (t) => {
  const s = setup(); t.after(s.close);
  s.auth.setPassword(TWELVE);
  assert.equal(await loginStatus(s, TWELVE), 200);
});

test('a password of 11 characters is refused and the earlier one still holds', async (t) => {
  const s = setup(); t.after(s.close);
  assert.throws(() => s.auth.setPassword(ELEVEN), REFUSAL);
  assert.equal(await loginStatus(s, ELEVEN), 401);
  assert.equal(await loginStatus(s, PASSWORD), 200);
});

/** A data folder with the earlier password, and the set-password command run on it as its own program. */
function setByCommand(password: string) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-length-'));
  const stored = <T>(fn: (auth: Auth) => T): T => {
    const db = openData(dir);
    try { return fn(new Auth(db)); } finally { db.close(); }
  };
  stored((auth) => auth.setPassword(PASSWORD));
  const env = { PATH: process.env.PATH ?? '', VIBMNGR_DATA: dir, VIBMNGR_NEW_PASSWORD: password };
  const r = spawnSync(process.execPath, [CLI, 'set-password'], { env, input: '', encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stored, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

test('the set-password command saves a password of 12 characters', (t) => {
  const r = setByCommand(TWELVE); t.after(r.remove);
  assert.equal(r.code, 0, r.out);
  r.stored((auth) => {
    assert.equal(auth.check(TWELVE), true);
    assert.equal(auth.check(PASSWORD), false);
  });
});

test('the set-password command refuses a password of 11 characters and keeps the old one', (t) => {
  const r = setByCommand(ELEVEN); t.after(r.remove);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, REFUSAL);
  r.stored((auth) => {
    assert.equal(auth.check(PASSWORD), true);
    assert.equal(auth.check(ELEVEN), false);
  });
});

test('change-password takes a new password of 12 characters', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: TWELVE });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(await loginStatus(s, TWELVE), 200);
});

test('change-password refuses a new password of 11 characters and keeps the old one', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: ELEVEN });
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.match(r.json.error, REFUSAL);
  assert.equal(await loginStatus(s, ELEVEN), 401);
  assert.equal(await loginStatus(s, PASSWORD), 200);
});

test('the status address says 12 is the shortest password, so the page and the rule agree', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.call('GET', '/api/auth/status');
  assert.equal(r.status, 200);
  assert.equal(r.json.minPassword, 12);
});
