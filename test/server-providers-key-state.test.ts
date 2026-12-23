// GET /api/providers for an OpenAI-compatible provider: connected once its key is saved, whatever a machine's hello said
// about it, and the key never comes back. The key here is fake.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { removeProviderKey, saveProviderKey } from '../server/engine/keys.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const KEY = 'sk-test-4711';
const NOTE = 'Not connected: the address of this AI provider is missing or not valid. Add it to connect.';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1','one')").run();
  const add = s.db.prepare('INSERT INTO providers (id, kind, name, base_url, created_at) VALUES (?,?,?,?,0)');
  const check = s.db.prepare('INSERT INTO machine_providers (machine_id, provider_id, ok, checked_at, note_tech, note_plain) VALUES (?,?,?,1,?,?)');
  add.run('api', 'openai-compat', 'Local', 'http://127.0.0.1:11434/v1');
  s.db.prepare('UPDATE providers SET models=? WHERE id=?').run('[{"id":"m1","tier":"standard","label":"m1"}]', 'api');
  check.run('m1', 'api', 0, 'base_url is missing or not valid', NOTE);
  const get = async (id: string) => {
    const r = await s.call('GET', '/api/providers');
    assert.equal(r.status, 200);
    return { raw: JSON.stringify(r.json), p: r.json.providers.find((p: any) => p.id === id) };
  };
  return { s, add, check, get };
}

function assertNeedsKey(p: any) {
  assert.equal(p.connected, false);
  assert.equal(p.hasKey, false);
  assert.equal(p.status.code, 'provider_needs_key');
  assert.equal(p.status.plain, 'Not connected: save its key to connect it.');
  assert.equal(p.note, null);
}

test('a saved key connects the provider, removing it disconnects it, and the key never comes back', async (t) => {
  const { s, get } = await world(t);
  assertNeedsKey((await get('api')).p);

  saveProviderKey(s.dir, 'api', KEY);
  const { raw, p } = await get('api');
  assert.equal(p.connected, true);
  assert.equal(p.hasKey, true);
  assert.deepEqual(p.status, words('provider_key_ready'));
  assert.equal(p.status.plain, 'Connected: its key is saved on this server.');
  assert.equal(p.note, null);
  assert.ok(!raw.includes(KEY), 'the answer holds the key');

  removeProviderKey(s.dir, 'api');
  assertNeedsKey((await get('api')).p);
});

test('a saved key without an address does not connect', async (t) => {
  const { s, add, get } = await world(t);
  add.run('blank', 'openai-compat', 'No address', '  ');
  saveProviderKey(s.dir, 'blank', KEY);
  const { p } = await get('blank');
  assert.equal(p.connected, false);
  assert.equal(p.hasKey, true);
  assert.equal(p.status.code, 'provider_needs_address');
});

test('another kind still counts machines and has no key, even with one in the file', async (t) => {
  const { s, add, check, get } = await world(t);
  add.run('cli', 'claude-code', 'Claude', null);
  check.run('m1', 'cli', 1, null, null);
  saveProviderKey(s.dir, 'cli', KEY);
  const { p } = await get('cli');
  assert.equal(p.connected, true);
  assert.equal(p.hasKey, false);
  assert.equal(p.status.code, 'provider_connected');
  assert.equal(p.status.plain, 'Connected on 1 machine.');
});
