// PUT and DELETE /api/providers/:id/key: the owner saves or removes an OpenAI-compatible provider's key. It is kept in
// the secrets file only: no answer, database row or database byte holds it. The keys here are fake.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE, providerKey } from '../server/engine/keys.ts';
import { PROVIDER_KEY_REFUSAL_CODES, words } from '../shared/words.ts';
import { all } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const KEY = 'sk-test-0123456789abcdefXYZ-not-a-real-key';
const PATH = '/api/providers/api1/key';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const add = s.db.prepare('INSERT INTO providers (id, kind, name, created_at) VALUES (?,?,?,0)');
  add.run('api1', 'openai-compat', 'Acme');
  add.run('api2', 'openai-compat', 'Other');
  add.run('cli', 'claude-code', 'Claude');
  return s;
}

/** Every file in the data folder but the secrets file: the database, its journal and whatever else is kept there. */
function filesBesidesSecrets(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((name) => name !== SECRETS_FILE && statSync(join(dir, name)).isFile());
}

function assertKeyNowhere(s: ReturnType<typeof setup>): void {
  for (const table of ['events', 'changes']) assert.ok(!JSON.stringify(all(s.db, `SELECT * FROM ${table}`)).includes(KEY), `${table} holds the key`);
  const files = filesBesidesSecrets(s.dir);
  assert.ok(files.some((f) => f.endsWith('.db') || f.endsWith('.sqlite')), `no database file among ${files.join(', ')}`);
  for (const f of files) assert.ok(!readFileSync(join(s.dir, f)).includes(KEY), `${f} holds the key`);
}

test('the owner saves a key: it reads back from the secrets file and is nowhere else', async (t) => {
  const s = await world(t);
  const rows = () => [all(s.db, 'SELECT * FROM events').length, all(s.db, 'SELECT * FROM changes').length];
  const before = rows();
  const r = await s.call('PUT', PATH, { api_key: `  ${KEY}\n` });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, note: words('provider_key_saved') });
  assert.equal(r.json.note.plain, 'Key saved. It is kept only on this server, never in the database.');
  assert.equal(providerKey(s.dir, 'api1'), KEY);
  assert.ok(!JSON.stringify(r.json).includes(KEY));
  assert.deepEqual(rows(), before, 'no undo line, which would have to keep the key');
  assertKeyNowhere(s);
  const list = await s.call('GET', '/api/providers');
  assert.ok(!JSON.stringify(list.json).includes(KEY));
});

test('DELETE removes that provider\'s key and keeps the others', async (t) => {
  const s = await world(t);
  await s.call('PUT', PATH, { api_key: KEY });
  await s.call('PUT', '/api/providers/api2/key', { api_key: 'sk-test-other-not-a-real-key' });
  const r = await s.call('DELETE', PATH);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, note: words('provider_key_removed') });
  assert.equal(r.json.note.plain, 'Key removed.');
  assert.equal(providerKey(s.dir, 'api1'), undefined);
  assert.equal(providerKey(s.dir, 'api2'), 'sk-test-other-not-a-real-key');
  assert.equal((await s.call('DELETE', PATH)).status, 200, 'removing a key that is not there is not an error');
  assertKeyNowhere(s);
});

test('a full token may save and remove a key; operate and read tokens may not', async (t) => {
  const s = await world(t);
  const full = await s.makeToken('full');
  for (const scope of ['operate', 'read']) {
    const token = await s.makeToken(scope);
    const put = await s.withToken(token, 'PUT', PATH, { api_key: KEY });
    assert.equal(put.status, 403, scope);
    assert.equal(put.json.needs_scope, 'full');
    assert.equal(providerKey(s.dir, 'api1'), undefined);
    assert.equal((await s.withToken(full, 'PUT', PATH, { api_key: KEY })).status, 200);
    const del = await s.withToken(token, 'DELETE', PATH);
    assert.equal(del.status, 403, scope);
    assert.equal(del.json.needs_scope, 'full');
    assert.equal(providerKey(s.dir, 'api1'), KEY);
    assert.equal((await s.withToken(full, 'DELETE', PATH)).status, 200);
  }
  assert.equal(providerKey(s.dir, 'api1'), undefined);
});

test('nobody who is not signed in saves a key', async (t) => {
  const s = await world(t);
  assert.equal((await s.raw(PATH, { method: 'PUT', body: { api_key: KEY } })).status, 401);
  assert.equal(providerKey(s.dir, 'api1'), undefined);
});

function refused(r: { status: number; json: any }, status: number, code: (typeof PROVIDER_KEY_REFUSAL_CODES)[number]) {
  assert.equal(r.status, status);
  assert.equal(r.json.code, code);
  assert.equal(r.json.error, words(code).plain);
  assert.equal(r.json.tech, words(code).tech);
  assert.ok(!JSON.stringify(r.json).includes(KEY), 'a refusal quotes the key');
}

test('an unknown provider is refused', async (t) => {
  const s = await world(t);
  refused(await s.call('PUT', '/api/providers/nothing/key', { api_key: KEY }), 404, 'provider_key_no_provider');
  refused(await s.call('DELETE', '/api/providers/nothing/key'), 404, 'provider_key_no_provider');
  assert.equal(providerKey(s.dir, 'nothing'), undefined);
});

test('a command-line provider takes no key', async (t) => {
  const s = await world(t);
  refused(await s.call('PUT', '/api/providers/cli/key', { api_key: KEY }), 409, 'provider_key_not_needed');
  refused(await s.call('DELETE', '/api/providers/cli/key'), 409, 'provider_key_not_needed');
  assert.equal(providerKey(s.dir, 'cli'), undefined);
});

test('a missing, non-text, blank or too long key is refused and the saved key stays', async (t) => {
  const s = await world(t);
  await s.call('PUT', PATH, { api_key: KEY });
  const tooLong = KEY + 'x'.repeat(4097 - KEY.length);
  for (const body of [{}, { api_key: null }, { api_key: 7 }, { api_key: [KEY] }, { api_key: '' }, { api_key: '   \n' }, { api_key: tooLong }]) {
    refused(await s.call('PUT', PATH, body), 400, 'provider_key_empty');
    assert.equal(providerKey(s.dir, 'api1'), KEY);
  }
  const longest = 'x'.repeat(4096);
  assert.equal((await s.call('PUT', PATH, { api_key: longest })).status, 200);
  assert.equal(providerKey(s.dir, 'api1'), longest);
});
