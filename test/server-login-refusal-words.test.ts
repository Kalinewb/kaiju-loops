// The refusals of the login and of changing the password, over HTTP through the real app: each has a status, a code,
// a technical wording and the plain sentence as the message, and none repeats what was typed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MIN_PASSWORD } from '../server/auth.ts';
import { LOGIN_REFUSAL_CODES, words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { PASSWORD, setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

type Server = ReturnType<typeof setup>;
const TYPED = 'typed-by-mistake-9731';
const WRONG = 'Wrong password.';
const CURRENT_WRONG = 'Your current password is wrong.';
const locked = (wait: string) => `Too many wrong passwords. Try again in ${wait}.`;

function refused(r: Reply, status: number, code: (typeof LOGIN_REFUSAL_CODES)[number], plain: string, params?: WordParams) {
  assert.equal(r.status, status);
  assert.deepEqual(r.json, { error: plain, code, tech: words(code, params).tech });
  const whole = JSON.stringify(r.json);
  for (const typed of [TYPED, PASSWORD]) assert.ok(!whole.includes(typed), 'the answer repeats a password');
}

const login = (s: Server, password: string, headers?: Record<string, string>) => s.call('POST', '/api/auth/login', { password }, headers);

/** A change of the password by a signed-in browser, or by a full token. */
async function changer(s: Server, who: 'a browser' | 'a full token') {
  const token = who === 'a full token' ? await s.makeToken('full') : '';
  if (!token) await s.login();
  return (current: string, next: string) => token
    ? s.withToken(token, 'POST', '/api/auth/change-password', { current, next })
    : s.call('POST', '/api/auth/change-password', { current, next });
}

test('login over plain HTTP from outside the home network is refused with login_needs_https and sets no cookie', async (t) => {
  const s = setup(); t.after(s.close);
  const r = await login(s, TYPED, { 'x-forwarded-for': '8.8.8.8' });
  refused(r, 403, 'login_needs_https', 'Login is only allowed over HTTPS when you are not on your home network. Open VibMngr at its https:// address, or connect from your home network, then log in again.');
  assert.equal(r.headers.get('set-cookie'), null);
});

test('the fifth wrong password at the login is followed by the lockout, with the minutes that are left', async (t) => {
  const s = setup(); t.after(s.close);
  let now = 0;
  s.limiter.now = () => now;
  for (let i = 0; i < 5; i++) {
    const r = await login(s, TYPED);
    refused(r, 401, 'login_wrong_password', WRONG);
    assert.equal(r.headers.get('set-cookie'), null);
  }
  const first = await login(s, PASSWORD);
  refused(first, 429, 'password_tries_locked', locked('1 minute'), { minutes: 1 });
  assert.equal(first.headers.get('set-cookie'), null);
  // Two more wrong tries, each after the lockout has ended: 2 minutes, then 4.
  for (const minutes of [2, 4]) {
    now += 3_600_000;
    refused(await login(s, TYPED), 401, 'login_wrong_password', WRONG);
    refused(await login(s, TYPED), 429, 'password_tries_locked', locked(`${minutes} minutes`), { minutes });
  }
  now += 61_000; // 2 minutes 59 seconds are left: rounded up
  refused(await login(s, TYPED), 429, 'password_tries_locked', locked('3 minutes'), { minutes: 3 });
});

for (const who of ['a browser', 'a full token'] as const) {
  test(`change-password by ${who}: the fifth wrong current password is followed by the lockout`, async (t) => {
    const s = setup(); t.after(s.close);
    let now = 0;
    s.limiter.now = () => now;
    const change = await changer(s, who);
    for (let i = 0; i < 5; i++) refused(await change(TYPED, 'another long password'), 401, 'password_current_wrong', CURRENT_WRONG);
    refused(await change(PASSWORD, 'another long password'), 429, 'password_tries_locked', locked('1 minute'), { minutes: 1 });
    for (const minutes of [2, 4]) {
      now += 3_600_000;
      refused(await change(TYPED, 'another long password'), 401, 'password_current_wrong', CURRENT_WRONG);
      refused(await change(TYPED, 'another long password'), 429, 'password_tries_locked', locked(`${minutes} minutes`), { minutes });
    }
  });

  test(`change-password by ${who}: a new password that is too short is refused with password_too_short`, async (t) => {
    const s = setup(); t.after(s.close);
    const change = await changer(s, who);
    const r = await change(PASSWORD, 'short-9731');
    refused(r, 400, 'password_too_short', 'The new password must be at least 12 characters.', { min: MIN_PASSWORD });
    assert.ok(!JSON.stringify(r.json).includes('short-9731'));
    assert.equal(r.headers.get('set-cookie'), null);
  });
}

test('LOGIN_REFUSAL_CODES holds exactly the five, and each has two different wordings', () => {
  assert.deepEqual([...LOGIN_REFUSAL_CODES].sort(), ['login_needs_https', 'login_wrong_password', 'password_current_wrong', 'password_too_short', 'password_tries_locked']);
  for (const code of LOGIN_REFUSAL_CODES) {
    const w = words(code, { minutes: 4, min: MIN_PASSWORD });
    assert.equal(w.code, code);
    assert.ok(w.tech.length > 0 && w.plain.length > 0);
    assert.notEqual(w.tech, w.plain);
  }
  assert.equal(words('password_tries_locked').plain, locked('a few minutes'));
});
