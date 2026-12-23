// POST /api/tokens refuses a locked-out login or token, so guessing the password cannot be kept up with fresh tokens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';

type Server = ReturnType<typeof setup>;

const MADE_BY_LOGIN = 'This login is locked out after wrong passwords, so it cannot create tokens. Try again in 1 minute.';
const MADE_BY_TOKEN = 'This token is locked out after wrong passwords, so it cannot create tokens. Try again in 1 minute.';
const FROM_LOGIN = 'The login that made this token is locked out after wrong passwords, so this token cannot create tokens. Try again in 1 minute.';
const FROM_ADDRESS = 'Too many wrong passwords came from this address with several tokens, so no token here can create tokens for now. Try again in 1 minute, or create it in the app.';

/** Five wrong current passwords from a browser login (the signed-in cookie) or, given a token, from that token. */
async function guessWrong(s: Server, token?: string) {
  for (let i = 0; i < 5; i++) {
    const r = token
      ? await s.withToken(token, 'POST', '/api/auth/change-password', { current: 'wrong', next: 'whatever long enough' })
      : await s.call('POST', '/api/auth/change-password', { current: 'wrong', next: 'whatever long enough' });
    assert.equal(r.status, 401);
  }
}

const count = async (s: Server) => (await s.call('GET', '/api/tokens')).json.length as number;
const create = (s: Server, token?: string, body: unknown = { name: 'new', scope: 'read' }) =>
  token ? s.withToken(token, 'POST', '/api/tokens', body) : s.call('POST', '/api/tokens', body);

test('a browser login locked out by wrong passwords cannot create tokens, and can again when the lock ends', async (t) => {
  const s = setup(); t.after(s.close);
  let clock = Date.now(); s.limiter.now = () => clock;
  await s.login();
  assert.equal((await create(s)).status, 201);
  const before = await count(s);
  await guessWrong(s);
  const r = await create(s);
  assert.equal(r.status, 429);
  assert.equal(r.json.error, MADE_BY_LOGIN);
  assert.equal(await count(s), before);
  clock += 30_000;
  assert.match((await create(s)).json.error, /Try again in 1 minute\.$/);
  clock += 31_000;
  assert.equal((await create(s)).status, 201);
  assert.equal(await count(s), before + 1);
});

test('a full token locked out by wrong passwords cannot create tokens, and can again when the lock ends', async (t) => {
  const s = setup(); t.after(s.close);
  let clock = Date.now(); s.limiter.now = () => clock;
  const full = await s.makeToken('full');
  assert.equal((await create(s, full)).status, 201);
  const before = await count(s);
  await guessWrong(s, full);
  const r = await create(s, full);
  assert.equal(r.status, 429);
  assert.equal(r.json.error, MADE_BY_TOKEN);
  assert.equal(await count(s), before);
  clock += 61_000;
  assert.equal((await create(s, full)).status, 201);
  assert.equal(await count(s), before + 1);
});

test('a token whose own login is locked cannot create tokens while it has no wrong tries of its own', async (t) => {
  const s = setup(); t.after(s.close);
  let clock = Date.now(); s.limiter.now = () => clock;
  await s.login();
  const first = (await s.call('POST', '/api/tokens', { name: 'one', scope: 'full' })).json.token as string;
  const second = (await s.call('POST', '/api/tokens', { name: 'two', scope: 'full' })).json.token as string;
  await guessWrong(s); // the browser login that made both tokens is now locked; neither token tried anything
  const before = await count(s);
  for (const tok of [first, second]) {
    const r = await create(s, tok);
    assert.equal(r.status, 429);
    assert.equal(r.json.error, FROM_LOGIN);
  }
  assert.equal(await count(s), before);
  clock += 61_000;
  assert.equal((await create(s, second)).status, 201);
  assert.equal(await count(s), before + 1);
});

test('after three tokens from three logins lock one address, a fourth token there cannot create tokens', async (t) => {
  const s = setup(); t.after(s.close);
  let clock = Date.now(); s.limiter.now = () => clock;
  const guessers: string[] = [];
  for (let i = 0; i < 3; i++) {
    await s.login(); // a new login each time, so each token has its own sign-in
    guessers.push((await s.call('POST', '/api/tokens', { name: `guesser ${i}`, scope: 'full' })).json.token);
  }
  await s.login();
  const fourth = (await s.call('POST', '/api/tokens', { name: 'fourth', scope: 'full' })).json.token as string;
  for (const g of guessers) await guessWrong(s, g); // 15 wrong tries from one address
  const before = await count(s);
  const r = await create(s, fourth);
  assert.equal(r.status, 429);
  assert.equal(r.json.error, FROM_ADDRESS);
  assert.equal(await count(s), before);
  clock += 61_000;
  assert.equal((await create(s, fourth)).status, 201);
  assert.equal(await count(s), before + 1);
});

test('one token guessing alone does not stop another token at the address from creating tokens', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const a = (await s.call('POST', '/api/tokens', { name: 'a', scope: 'full' })).json.token as string;
  await s.login();
  const b = (await s.call('POST', '/api/tokens', { name: 'b', scope: 'full' })).json.token as string;
  await guessWrong(s, a);
  assert.equal((await create(s, a)).json.error, MADE_BY_TOKEN);
  assert.equal((await create(s, b)).status, 201);
});

test('a good login or token that is not locked still creates tokens', async (t) => {
  const s = setup(); t.after(s.close);
  const full = await s.makeToken('full');
  const r = await create(s, full, { name: 'from token', scope: 'operate' });
  assert.equal(r.status, 201);
  assert.equal(r.json.scope, 'operate');
  assert.equal((await create(s)).status, 201);
});

test('a name or power level that is not text, or an unknown power level, is a 400', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const before = await count(s);
  for (const body of [{ name: 5, scope: 'read' }, { name: 'x', scope: 7 }, { name: ['x'], scope: 'read' }]) {
    const r = await create(s, undefined, body);
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'The token needs a name and a level, both written as text. Nothing was changed.');
  }
  const unknown = await create(s, undefined, { name: 'x', scope: 'root' });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /^That is not a level a token can have\. Choose "Look only", "Do the work" or "Everything"\./);
  assert.equal(await count(s), before);
});
