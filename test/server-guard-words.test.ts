// The exact words of the login, password and token-level refusals, with their statuses.
// Each asserted sentence is on one line, so a change to the words fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiTokens } from '../server/auth.ts';
import { PASSWORD, setup } from './helpers/server.ts';

const OUTSIDE = { 'x-forwarded-for': '203.0.113.9' };

test('login with no password set points to the steps on the login page', async (t) => {
  const s = setup({ password: null }); t.after(s.close);
  const r = await s.call('POST', '/api/auth/login', { password: 'anything at all' });
  assert.equal(r.status, 503);
  assert.equal(r.json.error, 'No password has been set yet. Choose one on the computer that runs VibMngr. The login page shows how.');
  assert.equal(r.json.code, 'login_no_password');
  assert.match(r.json.tech, /set-password/);
});

test('login over plain HTTP from outside the home network says to use HTTPS', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await s.call('POST', '/api/auth/login', { password: PASSWORD }, OUTSIDE);
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'Login is only allowed over HTTPS when you are not on your home network. Open VibMngr at its https:// address, or connect from your home network, then log in again.');
});

test('a token over plain HTTP from outside the home network says to use HTTPS', async (t) => {
  const s = setup(); t.after(s.close);
  const token = await s.makeToken('read');
  const r = await s.withToken(token, 'GET', '/api/me', undefined, OUTSIDE);
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'Tokens are only accepted over HTTPS when you are not on your home network. Use the https:// address of VibMngr.');
});

test('change-password with a wrong current password says so', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/auth/change-password', { current: 'not the password', next: 'a perfectly long new password' });
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'Your current password is wrong.');
});

test('change-password with a 5-character next password is refused and the old password still logs in', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: 'short' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'The new password must be at least 12 characters.');
  assert.equal((await s.login()).status, 200);
});

test('a read token on a write is refused and names the level it needs', async (t) => {
  const s = setup(); t.after(s.close);
  const read = await s.makeToken('read');
  const r = await s.withToken(read, 'POST', '/api/goals', {});
  assert.equal(r.status, 403);
  assert.ok(r.json.error.includes('It is for "Look only", and this needs "Do the work".'), r.json.error);
  assert.equal(r.json.needs_scope, 'operate');
  assert.equal(r.json.token_scope, 'read');
});

test('an operate token on the access tokens is refused and names the full level', async (t) => {
  const s = setup(); t.after(s.close);
  const operate = await s.makeToken('operate');
  const r = await s.withToken(operate, 'POST', '/api/tokens', { name: 'x', scope: 'read' });
  assert.equal(r.status, 403);
  assert.ok(r.json.error.includes('It is for "Do the work", and this needs "Everything".'), r.json.error);
  assert.equal(r.json.needs_scope, 'full');
  assert.equal(r.json.token_scope, 'operate');
});

test('a machine token on a person route is refused with the machine wording', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1', 'Laptop')").run();
  const machine = new ApiTokens(s.db).create('Laptop', 'runner', 'm1').token;
  const r = await s.withToken(machine, 'GET', '/api/now');
  assert.equal(r.status, 403);
  assert.equal(r.json.error, `This token belongs to a machine, so it can only be used for the machine's own jobs. Nothing was changed.`);
});

// The '"read" token' wording ("Looking at things needs a "read" token.") cannot be reached: no token level is below
// read, and every level may read, so a refusal never asks for read. Not tested on purpose.
