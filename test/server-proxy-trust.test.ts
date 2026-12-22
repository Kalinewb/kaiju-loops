// Forwarded headers (who connected, was it HTTPS) are believed only from a proxy the owner named, so nobody can
// type them in to dodge the login limits. The fake socket address goes in as the third argument of app.request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PASSWORD, setup } from './helpers/server.ts';

const HTTPS_ONLY = /^Login is only allowed over HTTPS when you are not on your home network/;

/** One call to the login with a given socket address and headers. */
async function login(s: ReturnType<typeof setup>, socket: string, headers: Record<string, string>, password = PASSWORD) {
  const res = await s.app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ password }),
  }, { incoming: { socket: { remoteAddress: socket } } });
  return { status: res.status, json: await res.json() as any, headers: res.headers };
}

test('with no trust, forwarded headers from a public socket are ignored', async (t) => {
  const s = setup({ app: { trustProxy: false } }); t.after(s.close);
  const r = await login(s, '8.8.8.8', { 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'https' });
  assert.equal(r.status, 403);
  assert.match(r.json.error, HTTPS_ONLY);
});

test('with no trust, a private socket logs in, and forged addresses give no extra password tries', async (t) => {
  const s = setup({ app: { trustProxy: false } }); t.after(s.close);
  const ok = await login(s, '192.168.1.7', { 'x-forwarded-for': '8.8.8.8' });
  assert.equal(ok.status, 200);
  for (let i = 1; i <= 5; i++) {
    const r = await login(s, '192.168.1.7', { 'x-forwarded-for': `10.1.2.${i}` }, 'wrong password');
    assert.equal(r.status, 401);
  }
  const locked = await login(s, '192.168.1.7', { 'x-forwarded-for': '10.1.2.99' }, 'wrong password');
  assert.equal(locked.status, 429);
  assert.match(locked.json.error, /^Too many wrong passwords/);
});

for (const socket of ['10.0.0.2', '::ffff:10.0.0.2']) {
  test(`a listed proxy (${socket}) is believed: the last forwarded address and the forwarded protocol count`, async (t) => {
    const s = setup({ app: { trustProxy: false, trustedProxies: ['10.0.0.2'] } }); t.after(s.close);
    const xff = { 'x-forwarded-for': '192.168.1.5, 8.8.8.8' }; // last entry is public: the earlier, forgeable one is not read
    const plain = await login(s, socket, xff);
    assert.equal(plain.status, 403);
    assert.match(plain.json.error, HTTPS_ONLY);
    const secure = await login(s, socket, { ...xff, 'x-forwarded-proto': 'https' });
    assert.equal(secure.status, 200);
    assert.match(secure.headers.get('set-cookie') ?? '', /;\s*Secure/i);
  });
}

test('a socket that is not in the list gets no belief, even with forwarded https', async (t) => {
  const s = setup({ app: { trustProxy: false, trustedProxies: ['10.0.0.2'] } }); t.after(s.close);
  const r = await login(s, '8.8.8.8', { 'x-forwarded-proto': 'https' });
  assert.equal(r.status, 403);
  assert.match(r.json.error, HTTPS_ONLY);
});

test('a token from a public untrusted socket with forged https is refused', async (t) => {
  const s = setup({ app: { trustProxy: false } }); t.after(s.close);
  const res = await s.app.request('/api/me', {
    headers: { authorization: 'Bearer not-a-real-token', 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.168.1.5' },
  }, { incoming: { socket: { remoteAddress: '8.8.8.8' } } });
  assert.equal(res.status, 403);
  assert.match((await res.json() as any).error, /^Tokens are only accepted over HTTPS when you are not on your home network/);
});
