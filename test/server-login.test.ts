import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Auth, LoginLimiter, MIN_PASSWORD, isPrivateIp, sessionDaysNotice, usableSessionDays } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { PASSWORD, setup } from './helpers/server.ts';

test('the API needs a login, and a wrong password is refused', async (t) => {
  const s = setup(); t.after(s.close);
  assert.equal((await s.call('GET', '/api/me')).status, 401);
  assert.equal((await s.call('POST', '/api/auth/login', { password: 'nope' })).status, 401);
  assert.equal((await s.login()).status, 200);
  assert.equal((await s.call('GET', '/api/me')).status, 200);
});

test('auth status says whether a password is set and whether you are in', async (t) => {
  const s = setup(); t.after(s.close);
  assert.deepEqual((await s.call('GET', '/api/auth/status')).json, { passwordSet: true, loggedIn: false, minPassword: MIN_PASSWORD });
  await s.login();
  assert.equal((await s.call('GET', '/api/auth/status')).json.loggedIn, true);
});

test('with no password set, login is unavailable', async (t) => {
  const s = setup({ password: null }); t.after(s.close);
  const r = await s.call('POST', '/api/auth/login', { password: 'x' });
  assert.equal(r.status, 503);
  assert.equal((await s.call('GET', '/api/auth/status')).json.passwordSet, false);
});

test('the password is stored only as a hash on the owner, and a short one is refused', (t) => {
  const s = setup(); t.after(s.close);
  const stored = (s.db.prepare("SELECT password_hash FROM users WHERE id='owner'").get() as { password_hash: string }).password_hash;
  assert.match(stored, /^scrypt\$/);
  assert.ok(!stored.includes(PASSWORD));
  assert.throws(() => s.auth.setPassword('short'), /at least 12/);
});

test('login from outside the home network over plain HTTP is refused', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.call('POST', '/api/auth/login', { password: PASSWORD }, { 'x-forwarded-for': '8.8.8.8' });
  assert.equal(r.status, 403);
  const ok = await s.call('POST', '/api/auth/login', { password: PASSWORD }, { 'x-forwarded-for': '8.8.8.8', 'x-forwarded-proto': 'https' });
  assert.equal(ok.status, 200);
});

test('five wrong passwords lock the login, with the wait in plain words', async (t) => {
  const s = setup(); t.after(s.close);
  for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', '/api/auth/login', { password: 'bad' })).status, 401);
  const locked = await s.login();
  assert.equal(locked.status, 429);
  assert.match(locked.json.error, /Too many wrong passwords\. Try again in 1 minute\./);
  // another address is not held back
  assert.equal((await s.call('POST', '/api/auth/login', { password: PASSWORD }, { 'x-forwarded-for': '192.168.1.99' })).status, 200);
});

test('the lockout doubles up to an hour and ends', () => {
  let now = 0;
  const limiter = new LoginLimiter(() => now);
  for (let i = 0; i < 5; i++) limiter.fail('a');
  assert.equal(limiter.retryAfter('a'), 60);
  now += 61_000;
  assert.equal(limiter.retryAfter('a'), 0);
  limiter.fail('a'); // the sixth wrong try: 2 minutes
  assert.equal(limiter.retryAfter('a'), 120);
  for (let i = 0; i < 20; i++) limiter.fail('a');
  assert.equal(limiter.retryAfter('a'), 3600);
  limiter.ok('a');
  assert.equal(limiter.retryAfter('a'), 0);
});

test('a right password clears the count', async (t) => {
  const s = setup(); t.after(s.close);
  for (let i = 0; i < 4; i++) await s.call('POST', '/api/auth/login', { password: 'bad' });
  assert.equal((await s.login()).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await s.call('POST', '/api/auth/login', { password: 'bad' })).status, 401);
});

test('logout ends the login', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
  assert.equal((await s.call('GET', '/api/me', undefined, { cookie: '' })).status, 401);
});

test('the login cookie is private to the page and not sent across sites', async (t) => {
  const s = setup(); t.after(s.close);
  const res = await s.raw('/api/auth/login', { method: 'POST', body: { password: PASSWORD } });
  const cookie = res.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.doesNotMatch(cookie, /Secure/i); // plain HTTP at home
  const secure = await s.raw('/api/auth/login', { method: 'POST', body: { password: PASSWORD }, headers: { 'x-forwarded-proto': 'https' } });
  assert.match(secure.headers.get('set-cookie')!, /Secure/i);
});

test('changing the password signs everyone else out and the new one works', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  assert.equal((await s.call('POST', '/api/auth/change-password', { current: 'wrong wrong wrong', next: 'a brand new password' })).status, 401);
  assert.equal((await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: 'short' })).status, 400);
  assert.equal((await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: 'a brand new password' })).status, 200);
  assert.equal((await s.call('GET', '/api/me')).status, 200); // this browser got a new login
  assert.equal((await s.call('POST', '/api/auth/login', { password: PASSWORD })).status, 401);
  assert.equal((await s.call('POST', '/api/auth/login', { password: 'a brand new password' })).status, 200);
});

test('a signed-in browser has five tries at the current password, then it is locked', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', '/api/auth/change-password', { current: 'wrong', next: 'a brand new password' })).status, 401);
  assert.equal((await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: 'a brand new password' })).status, 429);
});

test('writes that came from another website are blocked, and the app itself may write', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const from = (origin: string) => s.call('PATCH', '/api/me/prefs', { mode: 'advanced' }, { origin, host: 'loops.home:3210' });
  assert.equal((await from('https://evil.example')).status, 403);
  assert.equal((await from('null')).status, 403);
  assert.equal((await from('not a url')).status, 403);
  assert.equal((await from('http://loops.home:3210')).status, 200);
});

test('every reply carries the security headers, and the API is never cached', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.call('GET', '/api/health');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'same-origin');
  assert.match(r.headers.get('content-security-policy')!, /default-src 'self'/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('health is public and says only the version and commit', async (t) => {
  const s = setup(); t.after(s.close);
  assert.deepEqual((await s.call('GET', '/api/health')).json, { ok: true, version: 'test', commit: 'test' });
});

test('an address that is not part of the API answers in plain words', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('GET', '/api/nothing-here');
  assert.equal(r.status, 404);
  assert.match(r.json.error, /not part of VibMngr/);
});

test('a request that is not a JSON object is a plain 400, not a server fault', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('PATCH', '/api/me/prefs', [1, 2]);
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'What was sent could not be read. Try again from the app. Nothing was changed.');
  assert.match(r.json.tech, /not valid JSON/);
});

test('private addresses, and how long a login lasts', () => {
  for (const ip of ['127.0.0.1', '::1', '10.1.2.3', '192.168.0.9', '172.16.0.1', '172.31.255.255', '::ffff:192.168.1.5', 'fd12::1', 'fe80::1']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '2001:db8::1']) assert.equal(isPrivateIp(ip), false, ip);
  assert.equal(usableSessionDays(0), 14);
  assert.equal(usableSessionDays(1000), 400);
  assert.equal(usableSessionDays(30), 30);
  assert.equal(sessionDaysNotice(undefined), null);
  assert.equal(sessionDaysNotice('30'), null);
  assert.match(sessionDaysNotice('abc')!, /not a number of days/);
  assert.match(sessionDaysNotice('9999')!, /longer than the 400 days/);
});

test('sessions expire', () => {
  const db = openDb(':memory:');
  const auth = new Auth(db);
  const { token } = auth.createSession();
  assert.equal(auth.validSession(token), true);
  db.prepare('UPDATE sessions SET expires_at=?').run(Date.now() - 1);
  assert.equal(auth.validSession(token), false);
  assert.equal(auth.validSession(undefined), false);
  db.close();
});

test('the built web app is served, and any other address answers with its page', async (t) => {
  const webDir = mkdtempSync(join(tmpdir(), 'vibmngr-web-'));
  t.after(() => rmSync(webDir, { recursive: true, force: true }));
  mkdirSync(join(webDir, 'assets'));
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>VibMngr</title><div id="root"></div>');
  writeFileSync(join(webDir, 'assets', 'app-1a2b.js'), 'console.log(1)');
  writeFileSync(join(webDir, 'manifest.webmanifest'), '{"name":"VibMngr"}');
  const s = setup({ app: { webDir } }); t.after(s.close);
  const home = await s.app.request('/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /VibMngr/);
  assert.equal(home.headers.get('cache-control'), 'no-cache');
  const route = await s.app.request('/loops/N/people');
  assert.equal(route.status, 200);
  assert.match(await route.text(), /id="root"/);
  const asset = await s.app.request('/assets/app-1a2b.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('cache-control')!, /immutable/);
  assert.equal((await s.app.request('/assets/old-9z9z.js')).status, 404);
  // The API still answers first.
  assert.equal((await s.app.request('/api/health')).status, 200);
  assert.equal((await s.app.request('/api/unknown')).status, 401);
  assert.equal((await s.app.request('/manifest.webmanifest')).status, 200);
});
