// A caller that is revoked, logged out or locked out while its request body is still arriving gets nothing from
// POST /api/tokens or POST /api/auth/change-password: the caller and the locks are checked again once the body is in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { heldBody } from './helpers/held-body.ts';
import { setup, PASSWORD } from './helpers/server.ts';

type Server = ReturnType<typeof setup>;

const BAD_TOKEN = 'This access token is not valid. It may have been revoked or mistyped. Make a new one in the app.';
const LOG_IN = 'Please log in.';
const MADE_BY_TOKEN = 'This token is locked out after wrong passwords, so it cannot create tokens. Try again in 1 minute.';

const asToken = (token: string) => ({ authorization: `Bearer ${token}` });
const count = async (s: Server) => (await s.call('GET', '/api/tokens')).json.length as number;
const idOf = async (s: Server, name: string) => (await s.call('GET', '/api/tokens')).json.find((t: any) => t.name === name).id as string;
/** Five wrong current passwords sent with a token. */
async function guessWrong(s: Server, token: string) {
  for (let i = 0; i < 5; i++) {
    assert.equal((await s.withToken(token, 'POST', '/api/auth/change-password', { current: 'wrong', next: 'whatever long enough' })).status, 401);
  }
}

for (const by of ['another full token', 'the login'] as const) {
  test(`a full token revoked by ${by} while its body is held back makes no token`, async (t) => {
    const s = setup(); t.after(s.close);
    await s.login();
    const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'full' })).json.token as string;
    const other = (await s.call('POST', '/api/tokens', { name: 'other', scope: 'full' })).json.token as string;
    const id = await idOf(s, 'victim');
    const before = await count(s);
    const post = heldBody(s, 'POST', '/api/tokens', { 'content-type': 'application/json', ...asToken(victim) });
    await post.reading;
    const revoked = by === 'the login' ? await s.call('DELETE', `/api/tokens/${id}`) : await s.withToken(other, 'DELETE', `/api/tokens/${id}`);
    assert.equal(revoked.status, 200);
    const r = await post.finish(JSON.stringify({ name: 'sneaky', scope: 'full' }));
    assert.equal(r.status, 401);
    assert.equal(r.json.error, BAD_TOKEN);
    assert.equal(await count(s), before - 1); // only the revoked one is gone; nothing was made
    assert.ok(!(await s.call('GET', '/api/tokens')).json.some((x: any) => x.name === 'sneaky'));
  });
}

test('a browser login that logs out while its body is held back makes no token', async (t) => {
  const s = setup(); t.after(s.close);
  const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
  const before = await count(s);
  const post = heldBody(s, 'POST', '/api/tokens', { 'content-type': 'application/json', cookie });
  await post.reading;
  assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
  const r = await post.finish(JSON.stringify({ name: 'sneaky', scope: 'full' }));
  assert.equal(r.status, 401);
  assert.equal(r.json.error, LOG_IN);
  await s.login();
  assert.equal(await count(s), before);
});

test('a token that is not revoked while its body is held back still makes a token', async (t) => {
  const s = setup(); t.after(s.close);
  const full = await s.makeToken('full');
  const before = await count(s);
  const post = heldBody(s, 'POST', '/api/tokens', { 'content-type': 'application/json', ...asToken(full) });
  const r = await post.finish(JSON.stringify({ name: 'fine', scope: 'read' }));
  assert.equal(r.status, 201);
  assert.equal(await count(s), before + 1);
  const browser = heldBody(s, 'POST', '/api/tokens', { 'content-type': 'application/json', cookie: (await s.login()).headers.get('set-cookie')!.split(';')[0] });
  assert.equal((await browser.finish(JSON.stringify({ name: 'fine too', scope: 'read' }))).status, 201);
});

test('a token locked out while its body is held back gets the lock wording and makes no token', async (t) => {
  const s = setup(); t.after(s.close);
  let clock = Date.now(); s.limiter.now = () => clock;
  const full = await s.makeToken('full');
  const before = await count(s);
  const post = heldBody(s, 'POST', '/api/tokens', { 'content-type': 'application/json', ...asToken(full) });
  await post.reading;
  await guessWrong(s, full); // its own wrong passwords, made while the body is still arriving
  const r = await post.finish(JSON.stringify({ name: 'late', scope: 'read' }));
  assert.equal(r.status, 429);
  assert.equal(r.json.error, MADE_BY_TOKEN);
  assert.equal(await count(s), before);
  clock += 61_000;
  assert.equal((await s.withToken(full, 'POST', '/api/tokens', { name: 'later', scope: 'read' })).status, 201);
});

test('a browser login locked out while its body is held back gets the lock wording and makes no token', async (t) => {
  const s = setup(); t.after(s.close);
  const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
  const before = await count(s);
  const post = heldBody(s, 'POST', '/api/tokens', { 'content-type': 'application/json', cookie });
  await post.reading;
  for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', '/api/auth/change-password', { current: 'wrong', next: 'whatever long enough' })).status, 401);
  const r = await post.finish(JSON.stringify({ name: 'late', scope: 'read' }));
  assert.equal(r.status, 429);
  assert.match(r.json.error, /^This login is locked out after wrong passwords, so it cannot create tokens\./);
  assert.equal(await count(s), before);
});

test('a full token revoked while its change-password body is held back leaves the password unchanged', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'full' })).json.token as string;
  const id = await idOf(s, 'victim');
  const post = heldBody(s, 'POST', '/api/auth/change-password', { 'content-type': 'application/json', ...asToken(victim) });
  await post.reading;
  assert.equal((await s.call('DELETE', `/api/tokens/${id}`)).status, 200);
  const r = await post.finish(JSON.stringify({ current: PASSWORD, next: 'a brand new password' }));
  assert.equal(r.status, 401);
  assert.equal(r.json.error, BAD_TOKEN);
  assert.ok(s.auth.check(PASSWORD));
  assert.ok(!s.auth.check('a brand new password'));
});

test('a browser login that logs out while its change-password body is held back leaves the password unchanged', async (t) => {
  const s = setup(); t.after(s.close);
  const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
  const post = heldBody(s, 'POST', '/api/auth/change-password', { 'content-type': 'application/json', cookie });
  await post.reading;
  assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
  const r = await post.finish(JSON.stringify({ current: PASSWORD, next: 'a brand new password' }));
  assert.equal(r.status, 401);
  assert.equal(r.json.error, LOG_IN);
  assert.ok(s.auth.check(PASSWORD));
});

test('a token that is not revoked while its change-password body is held back still changes the password', async (t) => {
  const s = setup(); t.after(s.close);
  const full = await s.makeToken('full');
  const r = await heldBody(s, 'POST', '/api/auth/change-password', { 'content-type': 'application/json', ...asToken(full) }).finish(JSON.stringify({ current: PASSWORD, next: 'a brand new password' }));
  assert.equal(r.status, 200);
  assert.ok(s.auth.check('a brand new password'));
});
