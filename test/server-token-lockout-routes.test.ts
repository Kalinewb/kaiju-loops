// More of the password lock: the wording of the wait (rounded up to whole minutes), what token list and revoke do
// under a lock, that revoking cuts a token's link to the login that made it, and that a token made before a lock
// cannot be used to get round it on the routes that raise power or change credentials.
// Uses the setup of test/server-token-lockout.test.ts and the limiter's own clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, PASSWORD } from './helpers/server.ts';

type Server = ReturnType<typeof setup>;

const ADDRESS = '192.168.1.5'; // the address helpers/server.ts sends from
const NEW_PASSWORD = 'a different long password';

/** A server whose limiter runs on a clock the test moves. */
function clocked() {
  const s = setup();
  const clock = { at: Date.now() };
  s.limiter.now = () => clock.at;
  return { s, clock };
}

/** Wrong current passwords sent from the signed-in browser (5 free tries, then the lock starts at one minute). */
async function guessWrong(s: Server, token?: string) {
  for (let i = 0; i < 5; i++) {
    const body = { current: 'wrong', next: 'whatever long enough' };
    const r = token ? await s.withToken(token, 'POST', '/api/auth/change-password', body) : await s.call('POST', '/api/auth/change-password', body);
    assert.equal(r.status, 401);
  }
}

/** Puts a lock of an exact length on a limiter key: 5 free tries, then 2^(n-5) minutes. */
function lockFor(s: Server, key: string, minutes: 1 | 2 | 4) {
  const tries = 5 + Math.log2(minutes);
  for (let i = 0; i < tries; i++) s.limiter.fail(key);
  assert.equal(s.limiter.retryAfter(key), minutes * 60);
}

const tokenId = async (s: Server, name: string) => ((await s.call('GET', '/api/tokens')).json as { id: string; name: string }[]).find((t) => t.name === name)!.id;
const tokenCount = async (s: Server) => (await s.call('GET', '/api/tokens')).json.length as number;

// ---------- (1) the wait is rounded up to whole minutes ----------

// Seconds left -> the words. A lock of 4 minutes is moved along until exactly that many seconds are left.
const ROUNDING: [number, string][] = [
  [1, '1 minute'], [59, '1 minute'], [60, '1 minute'], [61, '2 minutes'], [119, '2 minutes'], [120, '2 minutes'],
  [121, '3 minutes'], [180, '3 minutes'], [181, '4 minutes'], [240, '4 minutes'],
];

test('the 429 text of a locked login says 1 minute up to 60 seconds left and rounds up beyond', async (t) => {
  const { s, clock } = clocked(); t.after(s.close);
  const start = clock.at;
  lockFor(s, ADDRESS, 4); // the login counts on the bare address
  for (const [left, words] of ROUNDING) {
    clock.at = start + (240 - left) * 1000;
    const r = await s.call('POST', '/api/auth/login', { password: PASSWORD });
    assert.equal(r.status, 429, `${left} s left`);
    assert.equal(r.json.error, `Too many wrong passwords. Try again in ${words}.`, `${left} s left`);
  }
  clock.at = start + 240_000;
  assert.equal((await s.login()).status, 200); // the lock has ended
});

test('the 429 text of a locked token says 1 minute up to 60 seconds left and rounds up beyond', async (t) => {
  const { s, clock } = clocked(); t.after(s.close);
  const full = await s.makeToken('full');
  const id = await tokenId(s, 'test full');
  const start = clock.at;
  lockFor(s, `pw-token:${id}`, 4);
  for (const [left, words] of ROUNDING) {
    clock.at = start + (240 - left) * 1000;
    const made = await s.withToken(full, 'POST', '/api/tokens', { name: 'x', scope: 'read' });
    assert.equal(made.status, 429, `${left} s left`);
    assert.equal(made.json.error, `This token is locked out after wrong passwords, so it cannot create tokens. Try again in ${words}.`, `${left} s left`);
    const pw = await s.withToken(full, 'POST', '/api/auth/change-password', { current: PASSWORD, next: NEW_PASSWORD });
    assert.equal(pw.status, 429, `${left} s left`);
    assert.equal(pw.json.error, `Too many wrong passwords. Try again in ${words}.`, `${left} s left`);
  }
});

test('the 429 text of a locked browser login, and of a token it made, rounds the same way', async (t) => {
  const { s, clock } = clocked(); t.after(s.close);
  await s.login();
  const made = (await s.call('POST', '/api/tokens', { name: 'made', scope: 'full' })).json.token as string;
  await guessWrong(s); // a lock of 60 s
  clock.at += 60_000;
  const wrong = await s.call('POST', '/api/auth/change-password', { current: 'wrong', next: NEW_PASSWORD });
  assert.equal(wrong.status, 401); // a sixth wrong try once the first lock has ended: a lock of 120 s
  const start = clock.at;
  for (const [left, words] of ROUNDING.filter(([seconds]) => seconds <= 120)) {
    clock.at = start + (120 - left) * 1000;
    const own = await s.call('POST', '/api/tokens', { name: 'x', scope: 'read' });
    assert.equal(own.status, 429, `${left} s left`);
    assert.equal(own.json.error, `This login is locked out after wrong passwords, so it cannot create tokens. Try again in ${words}.`, `${left} s left`);
    const linked = await s.withToken(made, 'POST', '/api/tokens', { name: 'x', scope: 'read' });
    assert.equal(linked.status, 429, `${left} s left`);
    assert.equal(linked.json.error, `The login that made this token is locked out after wrong passwords, so this token cannot create tokens. Try again in ${words}.`, `${left} s left`);
  }
});

test('the 429 text of a locked address rounds the same way', async (t) => {
  const { s, clock } = clocked(); t.after(s.close);
  const bystander = await s.makeToken('full');
  const start = clock.at;
  for (const id of ['guesser-1', 'guesser-2']) lockFor(s, `pw-token:${id}`, 4);
  for (let i = 0; i < 17; i++) s.limiter.fail(`pw-ip:${ADDRESS}`, 15, `guesser-${(i % 2) + 1}`); // 15 free tries, then 1, 2, 4 minutes
  assert.equal(s.limiter.retryAfter(`pw-ip:${ADDRESS}`), 240);
  for (const [left, words] of ROUNDING) {
    clock.at = start + (240 - left) * 1000;
    const r = await s.withToken(bystander, 'POST', '/api/tokens', { name: 'x', scope: 'read' });
    assert.equal(r.status, 429, `${left} s left`);
    assert.equal(r.json.error, `Too many wrong passwords came from this address with several tokens, so no token here can create tokens for now. Try again in ${words}, or create it in the app.`, `${left} s left`);
  }
});

// ---------- (2) token list and revoke while locked ----------
// Today the lock covers creating tokens and changing the password only. Listing and revoking stay open on purpose:
// revoking is how a person cuts off a token that is guessing, and listing is how they find it.

test('a locked-out browser login can still list tokens (200) and revoke one (200)', async (t) => {
  const { s } = clocked(); t.after(s.close);
  await s.login();
  const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'read' })).json as { id: string };
  await guessWrong(s);
  assert.equal((await s.call('POST', '/api/tokens', { name: 'refused', scope: 'read' })).status, 429);
  const list = await s.call('GET', '/api/tokens');
  assert.equal(list.status, 200);
  assert.ok(list.json.some((x: { id: string }) => x.id === victim.id));
  const gone = await s.call('DELETE', `/api/tokens/${victim.id}`);
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.json, { ok: true });
  assert.ok(!(await s.call('GET', '/api/tokens')).json.some((x: { id: string }) => x.id === victim.id));
});

test('a locked-out full token can still list tokens (200) and revoke another (200), but not itself (409)', async (t) => {
  const { s } = clocked(); t.after(s.close);
  const full = await s.makeToken('full');
  const fullId = await tokenId(s, 'test full');
  const victim = (await s.call('POST', '/api/tokens', { name: 'victim', scope: 'read' })).json as { id: string };
  await guessWrong(s, full);
  assert.equal((await s.withToken(full, 'POST', '/api/tokens', { name: 'refused', scope: 'read' })).status, 429);
  const list = await s.withToken(full, 'GET', '/api/tokens');
  assert.equal(list.status, 200);
  assert.ok(list.json.some((x: { id: string }) => x.id === victim.id));
  const self = await s.withToken(full, 'DELETE', `/api/tokens/${fullId}`);
  assert.equal(self.status, 409);
  assert.equal((await s.withToken(full, 'DELETE', `/api/tokens/${victim.id}`)).status, 200);
  // and a locked-out login can cut off the token that is guessing
  await s.login();
  assert.equal((await s.call('DELETE', `/api/tokens/${fullId}`)).status, 200);
  assert.equal((await s.withToken(full, 'GET', '/api/tokens')).status, 401);
});

test('a read or operate token gets 403 on token list and revoke, locked or not', async (t) => {
  const { s } = clocked(); t.after(s.close);
  const read = await s.makeToken('read');
  const operate = await s.makeToken('operate');
  const id = await tokenId(s, 'test read');
  await guessWrong(s);
  for (const tok of [read, operate]) {
    assert.equal((await s.withToken(tok, 'GET', '/api/tokens')).status, 403);
    assert.equal((await s.withToken(tok, 'DELETE', `/api/tokens/${id}`)).status, 403);
  }
});

// ---------- (3) revoking removes the link to the login that made the token ----------

// Token ids are never used twice, so a link left behind by a revoke cannot be reached through the API alone. To see
// whether the revoke dropped it, this test puts the revoked token's row back in the database, id and all, and uses it.
test('revoking a token drops its link: the same token id, back again, is not held by the old login\'s lock', async (t) => {
  const { s } = clocked(); t.after(s.close);
  await s.login(); // login A
  const made = (await s.call('POST', '/api/tokens', { name: 'first', scope: 'full' })).json as { id: string; token: string };
  await guessWrong(s); // A is locked, and stays locked: the clock does not move
  const row = s.db.prepare('SELECT id, name, token_hash, created_at, scope FROM api_tokens WHERE id=?').get(made.id) as Record<string, string | number>;
  const putBack = () => s.db.prepare('INSERT INTO api_tokens (id, name, token_hash, created_at, scope) VALUES (?,?,?,?,?)')
    .run(row.id, row.name, row.token_hash, row.created_at, row.scope);
  const create = () => s.withToken(made.token, 'POST', '/api/tokens', { name: 'x', scope: 'read' });

  // Taking the row out and putting it back does not free the token by itself: the link is still there.
  s.db.prepare('DELETE FROM api_tokens WHERE id=?').run(made.id);
  putBack();
  const held = await create();
  assert.equal(held.status, 429);
  assert.match(held.json.error, /^The login that made this token is locked out/);

  // Revoked through the API, the link is gone, though A is still locked.
  assert.equal((await s.call('DELETE', `/api/tokens/${made.id}`)).status, 200);
  assert.equal((await create()).status, 401);
  putBack();
  assert.equal((await s.call('POST', '/api/tokens', { name: 'x', scope: 'read' })).status, 429);
  assert.equal((await create()).status, 201);
});

test('a token made by another login after a revoke does not inherit the earlier login\'s lock', async (t) => {
  const { s, clock } = clocked(); t.after(s.close);
  await s.login(); // login A
  const first = (await s.call('POST', '/api/tokens', { name: 'first', scope: 'full' })).json as { id: string; token: string };
  await guessWrong(s); // A is locked
  const refused = await s.withToken(first.token, 'POST', '/api/tokens', { name: 'x', scope: 'read' });
  assert.equal(refused.status, 429); // linked to A
  assert.match(refused.json.error, /^The login that made this token is locked out/);
  assert.equal((await s.call('DELETE', `/api/tokens/${first.id}`)).status, 200); // A (locked) may revoke
  assert.equal((await s.withToken(first.token, 'GET', '/api/tokens')).status, 401); // the revoked token is dead
  // A different login, while A is still locked: its new token is not held by A's lock.
  assert.equal((await s.login()).status, 200); // login B: a new cookie, so a new sign-in with no wrong tries
  const second = await s.call('POST', '/api/tokens', { name: 'from b', scope: 'full' });
  assert.equal(second.status, 201);
  assert.equal(s.limiter.retryAfter(`pw-ip:${ADDRESS}`), 0);
  assert.equal((await s.withToken(second.json.token, 'POST', '/api/tokens', { name: 'again', scope: 'read' })).status, 201);
  clock.at += 61_000; // when A's lock ends nothing else changes for B's token
  assert.equal((await s.withToken(second.json.token, 'POST', '/api/tokens', { name: 'later', scope: 'read' })).status, 201);
});

test('a token made by a token keeps the same sign-in, so revoking its parent does not free it from the lock', async (t) => {
  const { s } = clocked(); t.after(s.close);
  await s.login();
  const parent = (await s.call('POST', '/api/tokens', { name: 'parent', scope: 'full' })).json as { id: string; token: string };
  const child = (await s.withToken(parent.token, 'POST', '/api/tokens', { name: 'child', scope: 'full' })).json as { id: string; token: string };
  await guessWrong(s); // the login that made both is locked
  assert.equal((await s.call('DELETE', `/api/tokens/${parent.id}`)).status, 200);
  const r = await s.withToken(child.token, 'POST', '/api/tokens', { name: 'x', scope: 'read' });
  assert.equal(r.status, 429);
  assert.match(r.json.error, /^The login that made this token is locked out/);
});

// ---------- (4) a token made before the lock cannot get round it ----------

test('a full token made before the lock cannot change the password, even with the right one, while its login is locked', async (t) => {
  const { s, clock } = clocked(); t.after(s.close);
  await s.login();
  const early = (await s.call('POST', '/api/tokens', { name: 'early', scope: 'full' })).json.token as string;
  await guessWrong(s);
  const before = await tokenCount(s);
  const r = await s.withToken(early, 'POST', '/api/auth/change-password', { current: PASSWORD, next: NEW_PASSWORD });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'Too many wrong passwords. Try again in 1 minute.');
  assert.equal(s.auth.check(PASSWORD), true); // nothing changed
  assert.equal(s.auth.check(NEW_PASSWORD), false);
  assert.equal((await s.withToken(early, 'POST', '/api/tokens', { name: 'x', scope: 'full' })).status, 429);
  assert.equal(await tokenCount(s), before);
  clock.at += 61_000; // the lock ends: the same token works again
  assert.equal((await s.withToken(early, 'POST', '/api/auth/change-password', { current: PASSWORD, next: NEW_PASSWORD })).status, 200);
  assert.equal(s.auth.check(NEW_PASSWORD), true);
});

test('a browser login locked by wrong passwords cannot change the password with the right one until the lock ends', async (t) => {
  const { s, clock } = clocked(); t.after(s.close);
  await s.login();
  await guessWrong(s);
  const r = await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: NEW_PASSWORD });
  assert.equal(r.status, 429);
  assert.equal(r.json.error, 'Too many wrong passwords. Try again in 1 minute.');
  assert.equal(s.auth.check(NEW_PASSWORD), false);
  clock.at += 61_000;
  assert.equal((await s.call('POST', '/api/auth/change-password', { current: PASSWORD, next: NEW_PASSWORD })).status, 200);
});

test('a token locked by wrong passwords cannot pass the lock by asking an older token to do it', async (t) => {
  const { s } = clocked(); t.after(s.close);
  await s.login();
  const a = (await s.call('POST', '/api/tokens', { name: 'a', scope: 'full' })).json.token as string;
  await s.login();
  const b = (await s.call('POST', '/api/tokens', { name: 'b', scope: 'full' })).json.token as string;
  await guessWrong(s, a); // a is locked; the address has used 5 of its 15 tries, so it is not
  assert.equal((await s.withToken(a, 'POST', '/api/auth/change-password', { current: PASSWORD, next: NEW_PASSWORD })).status, 429);
  assert.equal((await s.withToken(a, 'POST', '/api/tokens', { name: 'x', scope: 'full' })).status, 429);
  assert.equal(s.auth.check(NEW_PASSWORD), false);
  // b was made before and by another login, and has no lock of its own: it is not held (that is by design)
  assert.equal((await s.withToken(b, 'POST', '/api/tokens', { name: 'y', scope: 'read' })).status, 201);
});

test('the other routes that raise power or change credentials are closed to a read or operate token, lock or no lock', async (t) => {
  const { s } = clocked(); t.after(s.close);
  const read = await s.makeToken('read');
  const operate = await s.makeToken('operate');
  const routes: [string, string, unknown][] = [
    ['POST', '/api/tokens', { name: 'x', scope: 'full' }],
    ['POST', '/api/auth/change-password', { current: PASSWORD, next: NEW_PASSWORD }],
    ['POST', '/api/backups', {}],
  ];
  for (const tok of [read, operate]) {
    for (const [m, p, body] of routes) {
      const r = await s.withToken(tok, m, p, body);
      assert.equal(r.status, 403, `${m} ${p}`);
    }
  }
  assert.equal(s.auth.check(PASSWORD), true);
});
