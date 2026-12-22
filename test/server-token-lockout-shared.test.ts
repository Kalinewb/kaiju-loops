// A locked address stops POST /api/tokens for every token there only when two or more of the tokens that guessed
// from it are locked right now. One token guessing alone, or an ended lock, leaves the other tokens free.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';

const ADDRESS = 'pw-ip:192.168.1.5';
const tokenKey = (id: string) => `pw-token:${id}`;

/** A server with a stopped clock and three full tokens: two that will guess, and one that never does. */
async function threeTokens(t: TestContext) {
  const s = setup(); t.after(s.close);
  let clock = Date.now(); s.limiter.now = () => clock;
  await s.login();
  const make = async (name: string) => {
    const r = await s.call('POST', '/api/tokens', { name, scope: 'full' });
    assert.equal(r.status, 201);
    return r.json as { id: string; token: string };
  };
  const first = await make('first');
  const second = await make('second');
  const innocent = await make('innocent');
  /** Wrong tries with one token, counted against that token and against the address. */
  const guess = (id: string, tries: number) => {
    for (let i = 0; i < tries; i++) {
      s.limiter.fail(tokenKey(id), 5, id);
      s.limiter.fail(ADDRESS, 15, id);
    }
  };
  const pass = (ms: number) => { clock += ms; };
  const createAsInnocent = () => s.withToken(innocent.token, 'POST', '/api/tokens', { name: 'new', scope: 'read' });
  return { s, first, second, guess, pass, createAsInnocent };
}

test('one token guessing alone, with the address locked, does not stop another token creating tokens', async (t) => {
  const { s, first, guess, createAsInnocent } = await threeTokens(t);
  guess(first.id, 15);
  assert.ok(s.limiter.retryAfter(ADDRESS) > 0, 'the address is locked');
  assert.ok(s.limiter.retryAfter(tokenKey(first.id)) > 0, 'the only guesser is locked');
  assert.deepEqual(s.limiter.sources(ADDRESS), [first.id]);
  assert.equal((await createAsInnocent()).status, 201);
});

test('two tokens guessed from a locked address, but with one lock ended another token can create tokens', async (t) => {
  const { s, first, second, guess, pass, createAsInnocent } = await threeTokens(t);
  guess(second.id, 5); // a 1 minute lock
  pass(61_000);
  guess(first.id, 10);
  assert.ok(s.limiter.retryAfter(ADDRESS) > 0, 'the address is locked');
  assert.ok(s.limiter.retryAfter(tokenKey(first.id)) > 0, 'the first guesser is still locked');
  assert.equal(s.limiter.retryAfter(tokenKey(second.id)), 0, 'the second guesser is no longer locked');
  assert.deepEqual(s.limiter.sources(ADDRESS).sort(), [first.id, second.id].sort());
  assert.equal((await createAsInnocent()).status, 201);
});
