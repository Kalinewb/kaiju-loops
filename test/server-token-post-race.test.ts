// A caller that is revoked, logged out or locked out while its request body is still arriving gets nothing from
// POST /api/tokens or POST /api/auth/change-password: the caller and the locks are checked again once the body is in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, PASSWORD } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

type Server = ReturnType<typeof setup>;

const BAD_TOKEN = 'This access token is not valid. It may have been revoked or mistyped. Make a new one in the app.';
const LOG_IN = 'Please log in.';
const MADE_BY_TOKEN = 'This token is locked out after wrong passwords, so it cannot create tokens. Try again in 1 minute.';
const settle = () => new Promise((r) => setTimeout(r, 50)); // lets the server reach the point where it waits for the body

/**
 * Starts a POST whose body is held back: the server has the headers and is waiting for the rest.
 * `finish()` sends the body and returns the server's answer.
 */
function held(s: Server, path: string, headers: Record<string, string>, body: unknown) {
  let send!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      send = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify(body))); controller.close(); };
    },
  });
  const answer: Promise<Reply> = Promise.resolve(s.app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http', ...headers },
    body: stream,
    duplex: 'half',
  } as RequestInit)).then(s.read);
  return { finish: async () => { await settle(); send(); return answer; } };
}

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
    const post = held(s, '/api/tokens', asToken(victim), { name: 'sneaky', scope: 'full' });
    await settle();
    const revoked = by === 'the login' ? await s.call('DELETE', `/api/tokens/${id}`) : await s.withToken(other, 'DELETE', `/api/tokens/${id}`);
    assert.equal(revoked.status, 200);
    const r = await post.finish();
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
  const post = held(s, '/api/tokens', { cookie }, { name: 'sneaky', scope: 'full' });
  await settle();
  assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
  const r = await post.finish();
  assert.equal(r.status, 401);
  assert.equal(r.json.error, LOG_IN);
  await s.login();
  assert.equal(await count(s), before);
});

test('a token that is not revoked while its body is held back still makes a token', async (t) => {
  const s = setup(); t.after(s.close);
  const full = await s.makeToken('full');
  const before = await count(s);
  const post = held(s, '/api/tokens', asToken(full), { name: 'fine', scope: 'read' });
  const r = await post.finish();
  assert.equal(r.status, 201);
  assert.equal(await count(s), before + 1);
  const browser = held(s, '/api/tokens', { cookie: (await s.login()).headers.get('set-cookie')!.split(';')[0] }, { name: 'fine too', scope: 'read' });
  assert.equal((await browser.finish()).status, 201);
});

test('a token locked out while its body is held back gets the lock wording and makes no token', async (t) => {
  const s = setup(); t.after(s.close);
  let clock = Date.now(); s.limiter.now = () => clock;
  const full = await s.makeToken('full');
  const before = await count(s);
  const post = held(s, '/api/tokens', asToken(full), { name: 'late', scope: 'read' });
  await settle();
  await guessWrong(s, full); // its own wrong passwords, made while the body is still arriving
  const r = await post.finish();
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
  const post = held(s, '/api/tokens', { cookie }, { name: 'late', scope: 'read' });
  await settle();
  for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', '/api/auth/change-password', { current: 'wrong', next: 'whatever long enough' })).status, 401);
  const r = await post.finish();
  assert.equal(r.status, 429);
  assert.match(r.json.error, /^This login is locked out after wrong passwords, so it cannot create tokens\./);
  assert.equal(await count(s), before);
});

test('a full token revoked while its change-password body is held back leaves the password unchanged', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'full' })).json.token as string;
  const id = await idOf(s, 'victim');
  const post = held(s, '/api/auth/change-password', asToken(victim), { current: PASSWORD, next: 'a brand new password' });
  await settle();
  assert.equal((await s.call('DELETE', `/api/tokens/${id}`)).status, 200);
  const r = await post.finish();
  assert.equal(r.status, 401);
  assert.equal(r.json.error, BAD_TOKEN);
  assert.ok(s.auth.check(PASSWORD));
  assert.ok(!s.auth.check('a brand new password'));
});

test('a browser login that logs out while its change-password body is held back leaves the password unchanged', async (t) => {
  const s = setup(); t.after(s.close);
  const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
  const post = held(s, '/api/auth/change-password', { cookie }, { current: PASSWORD, next: 'a brand new password' });
  await settle();
  assert.equal((await s.call('POST', '/api/auth/logout')).status, 200);
  const r = await post.finish();
  assert.equal(r.status, 401);
  assert.equal(r.json.error, LOG_IN);
  assert.ok(s.auth.check(PASSWORD));
});

test('a token that is not revoked while its change-password body is held back still changes the password', async (t) => {
  const s = setup(); t.after(s.close);
  const full = await s.makeToken('full');
  const r = await held(s, '/api/auth/change-password', asToken(full), { current: PASSWORD, next: 'a brand new password' }).finish();
  assert.equal(r.status, 200);
  assert.ok(s.auth.check('a brand new password'));
});
