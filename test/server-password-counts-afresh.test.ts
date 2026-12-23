// A right current password at change-password clears the wrong-password counts, whether or not the new password is taken.
// Every test makes four wrong tries (one short of the lockout), sends the right password, then makes four more.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PASSWORD, setup } from './helpers/server.ts';

type Server = ReturnType<typeof setup>;

const NEXT = 'another long password';

const change = (s: Server, current: string, next: string, token?: string) =>
  token
    ? s.withToken(token, 'POST', '/api/auth/change-password', { current, next })
    : s.call('POST', '/api/auth/change-password', { current, next });

/** Four wrong current passwords, each answered as wrong and never as locked out. */
async function guessWrong(s: Server, token?: string) {
  for (let i = 0; i < 4; i++) {
    const r = await change(s, 'wrong', NEXT, token);
    assert.equal(r.status, 401, `wrong try ${i + 1}`);
    assert.equal(r.json.error, 'Your current password is wrong.');
  }
}

test('in a browser, a right current password with a too short new one starts the wrong tries afresh', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  await guessWrong(s);
  assert.equal((await change(s, PASSWORD, 'short')).status, 400);
  await guessWrong(s);
});

test('with an access token, a right current password with a too short new one starts the wrong tries afresh', async (t) => {
  const s = setup(); t.after(s.close);
  const token = await s.makeToken('full');
  await guessWrong(s, token);
  assert.equal((await change(s, PASSWORD, 'short', token)).status, 400);
  await guessWrong(s, token);
});

test('in a browser, saving a new password clears the wrong tries of the login that sent it', async (t) => {
  const s = setup(); t.after(s.close);
  // The browser gets a new login with the new password. A token made by the old login still shares its count,
  // so the token's tries show whether that count was cleared.
  const token = await s.makeToken('full');
  await guessWrong(s);
  assert.equal((await change(s, PASSWORD, NEXT)).status, 200);
  await guessWrong(s, token);
});

test('with an access token, saving a new password starts its wrong tries afresh', async (t) => {
  const s = setup(); t.after(s.close);
  const token = await s.makeToken('full');
  await guessWrong(s, token);
  assert.equal((await change(s, PASSWORD, NEXT, token)).status, 200);
  // The old password is now a wrong one, so these tries are still wrong.
  await guessWrong(s, token);
});
