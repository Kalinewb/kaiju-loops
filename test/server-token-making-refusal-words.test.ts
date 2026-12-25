// Every refusal from making an access token has a code and both wordings: a missing name and the four locks after
// wrong passwords. Removing the token in use says "remove", as the button on the Account page does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';
import { words, TOKEN_MAKING_REFUSAL_CODES } from '../shared/words.ts';

type Server = ReturnType<typeof setup>;

const ADDRESS = '192.168.1.5'; // the address helpers/server.ts sends from

/** A refusal as the Account page reads it: the plain wording, the code and a technical wording of its own. */
function refused(r: Reply, status: number, code: string, plain: string) {
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.error, plain);
  assert.ok(r.json.tech.includes(`(${status})`), r.json.tech);
  assert.notEqual(r.json.tech, r.json.error);
  assert.doesNotMatch(r.json.error, /revoke|request|\b[1-5]\d\d\b/i);
}

/** A server whose limiter stands still, so the minutes left are exact. */
function still() {
  const s = setup();
  const at = Date.now();
  s.limiter.now = () => at;
  return s;
}

/** Wrong tries on a key: 5 lock it for 1 minute, 7 for 4 minutes. */
const wrongTries = (s: Server, key: string, n: number, sources: string[] = []) => {
  for (let i = 0; i < n; i++) s.limiter.fail(key, 5, sources[i % sources.length]);
};

const tokenCount = async (s: Server) => (await s.call('GET', '/api/tokens')).json.length as number;
const idOf = async (s: Server, name: string) => ((await s.call('GET', '/api/tokens')).json as { id: string; name: string }[]).find((t) => t.name === name)!.id;
const make = { name: 'new', scope: 'read' };

test('no name, an empty one and one of spaces are each refused with token_name_needed and no token is made', async (t) => {
  const s = setup(); t.after(s.close);
  const full = await s.makeToken('full');
  const before = await tokenCount(s);
  for (const body of [{ scope: 'read' }, { name: '', scope: 'read' }, { name: '   ', scope: 'read' }, { name: null }]) {
    refused(await s.call('POST', '/api/tokens', body), 400, 'token_name_needed', 'Give the token a name.');
    refused(await s.withToken(full, 'POST', '/api/tokens', body), 400, 'token_name_needed', 'Give the token a name.');
  }
  assert.equal(await tokenCount(s), before);
});

test('the level is judged before the name', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  assert.equal((await s.call('POST', '/api/tokens', { name: '', scope: 'runner' })).json.code, 'token_bad_scope');
});

for (const [tries, wait] of [[5, '1 minute'], [7, '4 minutes']] as const) {
  test(`a locked token is refused with token_lock_self (${wait})`, async (t) => {
    const s = still(); t.after(s.close);
    const full = await s.makeToken('full');
    wrongTries(s, `pw-token:${await idOf(s, 'test full')}`, tries);
    refused(await s.withToken(full, 'POST', '/api/tokens', make), 429, 'token_lock_self',
      `This token is locked out after wrong passwords, so it cannot create tokens. Try again in ${wait}.`);
    assert.equal(await tokenCount(s), 1);
  });

  test(`an address locked by several tokens is refused with token_lock_address (${wait})`, async (t) => {
    const s = still(); t.after(s.close);
    const asking = await s.makeToken('full', 'asking');
    await s.makeToken('full', 'first');
    await s.makeToken('full', 'second');
    const guessers = [await idOf(s, 'first'), await idOf(s, 'second')];
    for (const id of guessers) wrongTries(s, `pw-token:${id}`, 5);
    wrongTries(s, `pw-ip:${ADDRESS}`, tries, guessers);
    refused(await s.withToken(asking, 'POST', '/api/tokens', make), 429, 'token_lock_address',
      `Too many wrong passwords came from this address with several tokens, so no token here can create tokens for now. Try again in ${wait}, or create it in the app.`);
    assert.equal(await tokenCount(s), 3);
  });

  test(`a token of a locked login is refused with token_lock_token_login, the login itself with token_lock_login (${wait})`, async (t) => {
    const s = still(); t.after(s.close);
    const cookie = (await s.login()).headers.get('set-cookie')!.split(';')[0];
    const full = await s.makeToken('full');
    const loginKey = `pw-session:${createHash('sha256').update(cookie.slice(cookie.indexOf('=') + 1)).digest('hex')}`;
    wrongTries(s, loginKey, tries);
    refused(await s.withToken(full, 'POST', '/api/tokens', make), 429, 'token_lock_token_login',
      `The login that made this token is locked out after wrong passwords, so this token cannot create tokens. Try again in ${wait}.`);
    refused(await s.call('POST', '/api/tokens', make), 429, 'token_lock_login',
      `This login is locked out after wrong passwords, so it cannot create tokens. Try again in ${wait}.`);
    assert.equal(await tokenCount(s), 1);
  });
}

test('each token making code has both wordings, with and without the minutes', () => {
  for (const code of TOKEN_MAKING_REFUSAL_CODES) {
    for (const params of [{}, { minutes: 1 }, { minutes: 4 }]) {
      const w = words(code, params);
      assert.equal(w.code, code);
      assert.notEqual(w.tech, w.plain);
      assert.doesNotMatch(w.plain, /revoke|request|\b[1-5]\d\d\b/i);
    }
    if (code !== 'token_name_needed') assert.match(words(code).plain, /in a few minutes/);
  }
});

test('removing the token in use is 409 and says Remove', async (t) => {
  const s = setup(); t.after(s.close);
  const full = await s.makeToken('full');
  refused(await s.withToken(full, 'DELETE', `/api/tokens/${await idOf(s, 'test full')}`), 409, 'token_revoke_self',
    'This access token is the one in use right now, so it cannot remove itself. Remove it on the Account page.');
  assert.equal(await tokenCount(s), 1);
});
