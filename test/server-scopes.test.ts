import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiTokens, TOKEN_SCOPES, scopeNeeded, tokenMay } from '../server/auth.ts';
import { PASSWORD, setup } from './helpers/server.ts';

type Call = [method: string, path: string];
const ME: Call = ['GET', '/api/me'];
const WHOAMI: Call = ['GET', '/api/whoami'];
const STREAM_LIST: Call = ['GET', '/api/backups'];
const PREFS: Call = ['PATCH', '/api/me/prefs'];
const UNDO: Call = ['POST', '/api/undo/nothing'];
const TOKENS_LIST: Call = ['GET', '/api/tokens'];
const TOKENS_MAKE: Call = ['POST', '/api/tokens'];
const TOKENS_REVOKE: Call = ['DELETE', '/api/tokens/nothing'];
const BACKUP_MAKE: Call = ['POST', '/api/backups'];
const PASSWORD_CHANGE: Call = ['POST', '/api/auth/change-password'];
const SETTINGS_GET: Call = ['GET', '/api/settings'];
const SETTINGS_SET: Call = ['PATCH', '/api/settings'];
const SOMETHING_GET: Call = ['GET', '/api/tasks'];
const SOMETHING_POST: Call = ['POST', '/api/tasks/N-1/stop'];
const SOMETHING_DELETE: Call = ['DELETE', '/api/assign-rules/x'];
const RUNNER_GET: Call = ['GET', '/api/runner/jobs'];
const RUNNER_POST: Call = ['POST', '/api/runner/heartbeat'];
const RUNNER_PUT: Call = ['PUT', '/api/runner/jobs/j1/log'];
const RUNNER_HELLO: Call = ['POST', '/api/runner/hello'];
const RUNNER_CLAIM: Call = ['POST', '/api/runner/claim'];
const RUNNER_EVENTS: Call = ['POST', '/api/runner/jobs/j1/events'];
const RUNNER_FINISH: Call = ['POST', '/api/runner/jobs/j1/finish'];

/** What each level may call. The single table the tests hold tokenMay to. */
const ALLOWED: Record<string, Call[]> = {
  read: [ME, WHOAMI, SOMETHING_GET],
  operate: [ME, WHOAMI, PREFS, UNDO, SOMETHING_GET, SOMETHING_POST, SOMETHING_DELETE],
  full: [ME, WHOAMI, PREFS, UNDO, SOMETHING_GET, SOMETHING_POST, SOMETHING_DELETE, STREAM_LIST, TOKENS_LIST, TOKENS_MAKE, TOKENS_REVOKE, BACKUP_MAKE, PASSWORD_CHANGE, SETTINGS_GET, SETTINGS_SET],
  runner: [RUNNER_GET, RUNNER_POST, RUNNER_PUT, RUNNER_HELLO, RUNNER_CLAIM, RUNNER_EVENTS, RUNNER_FINISH],
};
const EVERYTHING: Call[] = [ME, WHOAMI, STREAM_LIST, PREFS, UNDO, TOKENS_LIST, TOKENS_MAKE, TOKENS_REVOKE, BACKUP_MAKE, PASSWORD_CHANGE, SETTINGS_GET, SETTINGS_SET, SOMETHING_GET, SOMETHING_POST, SOMETHING_DELETE, RUNNER_GET, RUNNER_POST, RUNNER_PUT, RUNNER_HELLO, RUNNER_CLAIM, RUNNER_EVENTS, RUNNER_FINISH];

test('tokenMay: each level may make exactly its own calls', () => {
  for (const scope of TOKEN_SCOPES) {
    for (const [method, path] of EVERYTHING) {
      const want = ALLOWED[scope].some(([m, p]) => m === method && p === path);
      assert.equal(tokenMay(scope, method, path), want, `${scope} ${method} ${path} should ${want ? '' : 'not '}be allowed`);
    }
  }
});

test('tokenMay: the rules hold for tricky paths, and an unknown level may do nothing', () => {
  // runner reaches only /api/runner/*
  for (const p of ['/api/me', '/api/runnerx', '/api/', '/', '/api/tokens']) assert.equal(tokenMay('runner', 'GET', p), false, p);
  assert.equal(tokenMay('runner', 'DELETE', '/api/runner'), true);
  // nothing else reaches /api/runner/*, however it is written
  for (const scope of ['read', 'operate', 'full']) for (const p of ['/api/runner/x', '/api/runner', '/api//runner/x', '/api/Runner/x', '/API/RUNNER/x']) assert.equal(tokenMay(scope, 'GET', p), false, `${scope} ${p}`);
  // the keys to the house, however they are written
  for (const p of ['/api/tokens', '/api/tokens/', '/api//tokens', '/api/Tokens', '/api/backups/x', '/api/settings/x', '/api/auth/change-password', '/api/auth/status']) {
    assert.equal(tokenMay('read', 'GET', p), false, `read ${p}`);
    assert.equal(tokenMay('operate', 'POST', p), false, `operate ${p}`);
    assert.equal(tokenMay('full', 'POST', p), true, `full ${p}`);
  }
  // read never writes
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal(tokenMay('read', m, '/api/tasks'), false, m);
  assert.equal(tokenMay('read', 'HEAD', '/api/tasks'), true);
  // unknown or damaged levels
  for (const scope of ['', 'admin', 'drafts', 'manager', 'FULL']) assert.equal(tokenMay(scope, 'GET', '/api/me'), false, scope);
});

test('scopeNeeded names the weakest level that may make the call', () => {
  assert.equal(scopeNeeded('GET', '/api/me'), 'read');
  assert.equal(scopeNeeded('POST', '/api/tasks/N-1/stop'), 'operate');
  assert.equal(scopeNeeded('POST', '/api/tokens'), 'full');
  assert.equal(scopeNeeded('GET', '/api/runner/jobs'), 'runner');
});

/** Makes a token of each level the way the server does: people's through the route, a machine's with its machine. */
async function tokensOfEveryLevel(s: ReturnType<typeof setup>) {
  const out: Record<string, string> = {};
  for (const scope of ['read', 'operate', 'full']) out[scope] = await s.makeToken(scope);
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1', 'Laptop')").run();
  out.runner = new ApiTokens(s.db).create('Laptop', 'runner', 'm1').token;
  return out;
}

for (const scope of TOKEN_SCOPES) {
  test(`the ${scope} token is let through where tokenMay says, and refused with a plain reason elsewhere`, async (t) => {
    const s = setup(); t.after(s.close);
    const tokens = await tokensOfEveryLevel(s);
    for (const [method, path] of EVERYTHING) {
      const r = await s.withToken(tokens[scope], method, path, method === 'GET' ? undefined : {});
      const allowed = ALLOWED[scope].some(([m, p]) => m === method && p === path);
      if (allowed) assert.notEqual(r.status, 403, `${scope} ${method} ${path} was refused: ${JSON.stringify(r.json)}`);
      else {
        assert.equal(r.status, 403, `${scope} ${method} ${path} should be refused, got ${r.status}`);
        assert.match(r.json.error, /cannot do that|belongs to a machine/);
        assert.equal(r.json.token_scope, scope === 'runner' ? 'runner' : scope);
        assert.ok(!/needs_scope/.test(r.json.error));
      }
    }
  });
}

test('what the owner sees when a token is refused names the level it needs', async (t) => {
  const s = setup(); t.after(s.close);
  const read = await s.makeToken('read');
  const r = await s.withToken(read, 'PATCH', '/api/me/prefs', { mode: 'advanced' });
  assert.equal(r.status, 403);
  assert.equal(r.json.needs_scope, 'operate');
  assert.match(r.json.error, /for "Look only", and this needs "Do the work"/);
  const p = await s.withToken(read, 'GET', '/api/tokens');
  assert.equal(p.json.needs_scope, 'full');
});

test('a read token really cannot change anything, an operate token can change prefs', async (t) => {
  const s = setup(); t.after(s.close);
  const read = await s.makeToken('read'), operate = await s.makeToken('operate');
  assert.equal((await s.withToken(read, 'PATCH', '/api/me/prefs', { mode: 'advanced' })).status, 403);
  assert.equal((await s.withToken(read, 'GET', '/api/me')).json.mode, 'simple');
  assert.equal((await s.withToken(operate, 'PATCH', '/api/me/prefs', { mode: 'advanced' })).status, 200);
  assert.equal((await s.withToken(read, 'GET', '/api/me')).json.mode, 'advanced');
});

test('the owner signed in reaches everything except the machine routes', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  for (const [method, path] of [ME, TOKENS_LIST, STREAM_LIST, SETTINGS_GET, SOMETHING_GET] as Call[]) assert.notEqual((await s.call(method, path)).status, 403, path);
  const r = await s.call('GET', '/api/runner/jobs');
  assert.equal(r.status, 403);
  assert.match(r.json.error, /machine/);
});

test('whoami says who is asking, never the token itself', async (t) => {
  const s = setup(); t.after(s.close);
  const token = await s.makeToken('operate', 'Build loop');
  const r = await s.withToken(token, 'GET', '/api/whoami');
  assert.deepEqual(r.json, { via: 'token', name: 'Build loop', scope: 'operate' });
  assert.ok(!JSON.stringify(r.json).includes(token));
  assert.deepEqual((await s.call('GET', '/api/whoami')).json, { via: 'login', name: 'You', scope: 'owner' });
});

test('tokens: made, listed without their secret, revoked, and then refused', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const made = await s.call('POST', '/api/tokens', { name: '  Phone  ', scope: 'read' });
  assert.equal(made.status, 201);
  assert.match(made.json.token, /^vmt_/);
  const list = await s.call('GET', '/api/tokens');
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].name, 'Phone');
  assert.ok(!JSON.stringify(list.json).includes(made.json.token) && !('token_hash' in list.json[0]));
  assert.equal((await s.withToken(made.json.token, 'GET', '/api/me')).status, 200);
  assert.equal((await s.call('DELETE', `/api/tokens/${made.json.id}`)).status, 200);
  assert.equal((await s.withToken(made.json.token, 'GET', '/api/me')).status, 401);
  assert.equal((await s.call('GET', '/api/tokens')).json.length, 0);
});

test('tokens: a name is needed, a machine token cannot be made by hand, the secret is stored only as a hash', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  assert.equal((await s.call('POST', '/api/tokens', { name: '   ' })).status, 400);
  const runner = await s.call('POST', '/api/tokens', { name: 'x', scope: 'runner' });
  assert.equal(runner.status, 400);
  assert.match(runner.json.error, /machine/);
  assert.equal((await s.call('POST', '/api/tokens', { name: 'x', scope: 'admin' })).status, 400);
  const def = await s.call('POST', '/api/tokens', { name: 'default' });
  assert.equal(def.json.scope, 'read');
  const stored = JSON.stringify(s.db.prepare('SELECT * FROM api_tokens').all());
  assert.ok(!stored.includes(def.json.token));
});

test('a full token cannot revoke itself', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const made = (await s.call('POST', '/api/tokens', { name: 'f', scope: 'full' })).json;
  const r = await s.withToken(made.token, 'DELETE', `/api/tokens/${made.id}`);
  assert.equal(r.status, 409);
});

test('an unknown token is refused, and many unknown tokens lock that address out for a while', async (t) => {
  const s = setup(); t.after(s.close);
  const good = await s.makeToken('read');
  for (let i = 0; i < 5; i++) assert.equal((await s.withToken(`vmt_${'x'.repeat(30)}${i}`, 'GET', '/api/me')).status, 401);
  const locked = await s.withToken(`vmt_${'y'.repeat(30)}`, 'GET', '/api/me');
  assert.equal(locked.status, 429);
  // The password login is not locked by them, and a token that is good is never refused by the lockout.
  assert.equal((await s.call('POST', '/api/auth/login', { password: PASSWORD })).status, 200);
  assert.equal((await s.withToken(good, 'GET', '/api/me')).status, 200);
});

test('a token is only accepted over HTTPS from outside the home network', async (t) => {
  const s = setup(); t.after(s.close);
  const token = await s.makeToken('read');
  const plain = await s.withToken(token, 'GET', '/api/me', undefined, { 'x-forwarded-for': '8.8.8.8' });
  assert.equal(plain.status, 403);
  assert.match(plain.json.error, /HTTPS/);
  const secure = await s.withToken(token, 'GET', '/api/me', undefined, { 'x-forwarded-for': '8.8.8.8', 'x-forwarded-proto': 'https' });
  assert.equal(secure.status, 200);
});

test('only a full token may change the password, and wrong passwords through a token are limited', async (t) => {
  const s = setup(); t.after(s.close);
  const operate = await s.makeToken('operate'), full = await s.makeToken('full');
  assert.equal((await s.withToken(operate, 'POST', '/api/auth/change-password', { current: PASSWORD, next: 'another long password' })).status, 403);
  for (let i = 0; i < 5; i++) assert.equal((await s.withToken(full, 'POST', '/api/auth/change-password', { current: 'wrong', next: 'another long password' })).status, 401);
  assert.equal((await s.withToken(full, 'POST', '/api/auth/change-password', { current: PASSWORD, next: 'another long password' })).status, 429);
});

test('the join route needs no login (the machine has no token yet), and nothing else under /api/runner is open', async (t) => {
  const s = setup(); t.after(s.close);
  const noCode = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: {} }));
  assert.equal(noCode.status, 400, 'it asks for a code, not for a login');
  assert.equal((await s.read(await s.raw('/api/runner/hello', { method: 'POST', body: {} }))).status, 401);
  assert.equal((await s.read(await s.raw('/api/runner/jobs/j1/finish', { method: 'POST', body: {} }))).status, 401);
  assert.equal((await s.read(await s.raw('/api/runner/join', { method: 'GET' }))).status, 401, 'only the POST is open');
  // The join route still gets the security headers and the cross-site block.
  const res = await s.raw('/api/runner/join', { method: 'POST', body: {} });
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const cross = await s.read(await s.raw('/api/runner/join', { method: 'POST', body: {}, headers: { origin: 'https://evil.example' } }));
  assert.equal(cross.status, 403);
});
