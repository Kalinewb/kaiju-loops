// A saved key without an address names the missing address as the reason, and correcting a provider says so when nobody
// can know whether a key is saved. The keys here are made up.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE, saveProviderKey } from '../server/engine/keys.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const KEY = 'sk-test-4711-not-a-real-key';
const MARKER = 'marker-text-inside-the-keys-file';
const ADDRESS = 'http://127.0.0.1:11434/v1';
const BLANKS = [null, '', '   '];
const UNKNOWN_PLAIN = 'The file with the saved keys could not be used, so it is not known whether a saved key is sent to the new address.';
const UNKNOWN_TECH = 'whether a key is saved is not known, because secrets.json could not be used';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const said: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { said.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' ')); });
  }
  const file = join(s.dir, SECRETS_FILE);
  const add = (id: string, address: string | null, models = '[]') =>
    s.db.prepare("INSERT INTO providers (id, kind, name, models, base_url, created_at) VALUES (?,'openai-compat',?,?,?,0)").run(id, id, models, address);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await s.call(method, path, body);
    const all = JSON.stringify(r.json) + said.join('\n');
    for (const secret of [KEY, MARKER, s.dir]) assert.ok(!all.includes(secret), `the answer or the console says ${secret}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const get = async (id = 'api') => (await call('GET', '/api/providers')).providers.find((p: any) => p.id === id);
  const patch = (body: unknown, id = 'api') => call('PATCH', `/api/providers/${id}`, body);
  const address = () => (s.db.prepare("SELECT base_url FROM providers WHERE id='api'").get() as { base_url: string | null }).base_url;
  return { s, file, add, get, patch, address };
}

const damage = (file: string) => writeFileSync(file, `{"providers": ${MARKER} ${KEY}`);
const block = (file: string) => { rmSync(file, { force: true }); mkdirSync(file); };

test('a saved key without an address names the address as what is missing', async (t) => {
  const { s, add, get } = await world(t);
  for (const [i, blank] of BLANKS.entries()) {
    add(`blank${i}`, blank);
    saveProviderKey(s.dir, `blank${i}`, KEY);
    const p = await get(`blank${i}`);
    assert.deepEqual(p.status, words('provider_needs_address'));
    assert.equal(p.status.plain, 'Not connected: its key is saved, but it has no address. Add the address under "Change or remove".');
    assert.equal(p.status.tech, 'openai-compat provider is not ready: a key is saved, but base_url is empty');
    assert.equal(p.connected, false);
    assert.equal(p.hasKey, true);
  }
});

test('with no key and no address it asks for the key', async (t) => {
  const { add, get } = await world(t);
  for (const [i, blank] of BLANKS.entries()) {
    add(`blank${i}`, blank);
    const p = await get(`blank${i}`);
    assert.deepEqual(p.status, words('provider_needs_key'));
    assert.equal(p.connected, false);
    assert.equal(p.hasKey, false);
  }
});

test('a damaged keys file stays the reason when the address is missing too', async (t) => {
  const { file, add, get } = await world(t);
  add('api', null);
  damage(file);
  assert.deepEqual((await get()).status, words('provider_list_keys_damaged'));
});

for (const [models, code] of [['[]', 'provider_needs_model'], ['[{"id":"m1","tier":"standard","label":"m1"}]', 'provider_key_ready']] as const) {
  test(`adding the missing address leads to ${code}`, async (t) => {
    const { s, add, get, patch } = await world(t);
    add('api', null, models);
    saveProviderKey(s.dir, 'api', KEY);
    await patch({ base_url: ADDRESS });
    const p = await get();
    assert.deepEqual(p.status, words(code));
    assert.equal(p.connected, true);
  });
}

for (const [what, spoil] of [['damaged', damage], ['unreadable', block]] as const) {
  test(`with a ${what} keys file a correction is saved and does not claim that no key is saved`, async (t) => {
    const { file, add, patch, address } = await world(t);
    add('api', ADDRESS);
    spoil(file);

    const moved = await patch({ base_url: 'https://two.example/v1' });
    assert.ok(moved.changeId);
    assert.equal(address(), 'https://two.example/v1');
    assert.equal(moved.note.code, 'provider_changed');
    assert.equal(moved.note.plain, `Changed api. ${UNKNOWN_PLAIN}`);
    assert.equal(moved.note.tech, `openai-compat provider api changed; address changed; ${UNKNOWN_TECH}`);

    const renamed = await patch({ name: 'Bolt' });
    assert.ok(renamed.changeId);
    assert.equal(renamed.note.plain, 'Changed Bolt.');
    assert.equal(renamed.note.tech, `openai-compat provider Bolt changed; address unchanged; ${UNKNOWN_TECH}`);
  });
}

for (const hasKey of [true, false]) {
  test(`with a usable keys file the note says that ${hasKey ? 'the saved key goes to the new address' : 'no key is saved'}`, async (t) => {
    const { s, add, patch } = await world(t);
    add('api', ADDRESS);
    if (hasKey) saveProviderKey(s.dir, 'api', KEY);
    const { note } = await patch({ base_url: 'https://two.example/v1' });
    assert.equal(note.plain, `Changed api.${hasKey ? ' Its saved key is sent to the new address from now on.' : ''}`);
    assert.equal(note.tech, `openai-compat provider api changed; address changed; ${hasKey ? 'a key is saved for it' : 'no key is saved for it'}`);
  });
}
