// GET /api/providers says the true reason: no model listed, a keys file that cannot be used, or a machine that sent only a
// technical note. The key here is fake.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE, keyFileProblem, saveProviderKey } from '../server/engine/keys.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const KEY = 'sk-test-4711-not-a-real-key';
const MARKER = 'marker-text-inside-the-keys-file';
const MODEL = (tier: string) => JSON.stringify([{ id: 'm1', tier, label: 'm1' }]);

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const said: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { said.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' ')); });
  }
  const add = (id: string, models = '[]', kind = 'openai-compat') =>
    s.db.prepare('INSERT INTO providers (id, kind, name, models, base_url, created_at) VALUES (?,?,?,?,?,0)')
      .run(id, kind, id, models, kind === 'openai-compat' ? `http://127.0.0.1:11434/${id}` : null);
  const setModels = (models: string) => s.db.prepare("UPDATE providers SET models=? WHERE id='api'").run(models);
  const file = join(s.dir, SECRETS_FILE);
  const get = async (id = 'api') => {
    const r = await s.call('GET', '/api/providers');
    assert.equal(r.status, 200);
    const all = JSON.stringify(r.json) + said.join('\n');
    for (const secret of [KEY, MARKER, s.dir]) assert.ok(!all.includes(secret), `the answer or the console says ${secret}`);
    return r.json.providers.find((p: any) => p.id === id);
  };
  return { s, add, setModels, file, get };
}

function assertState(p: any, code: string, connected: boolean, hasKey: boolean) {
  assert.deepEqual(p.status, words(code));
  assert.equal(p.connected, connected);
  assert.equal(p.hasKey, hasKey);
  assert.equal(p.note, null);
}

test('with an address and a key but no usable model, it says a model is needed', async (t) => {
  const { s, add, setModels, get } = await world(t);
  add('api');
  saveProviderKey(s.dir, 'api', KEY);
  for (const models of ['[]', '{"id":"m1","tier":"standard"}', '[{"id":"m1","tier":"huge"},{"id":"m2"},null]']) {
    setModels(models);
    const p = await get();
    assertState(p, 'provider_needs_model', true, true);
    assert.equal(p.status.plain, 'Its key is saved, but it has no model yet, so it cannot do any work. Add one under "Models".');
    assert.ok(p.status.tech.length > 0);
  }
  for (const tier of ['small', 'standard', 'strong']) {
    setModels(MODEL(tier));
    assertState(await get(), 'provider_key_ready', true, true);
  }
  const r = await s.call('PUT', '/api/providers/api/models', { models: [] });
  assert.equal(r.status, 200);
  assertState(await get(), 'provider_needs_model', true, true);
});

test('with no key it asks for the key, also when it has no model', async (t) => {
  const { add, get } = await world(t);
  add('api');
  assertState(await get(), 'provider_needs_key', false, false);
});

test('a keys file that cannot be used is the reason, and a missing one is not', async (t) => {
  const { add, file, get } = await world(t);
  add('api', MODEL('standard'));
  assertState(await get(), 'provider_needs_key', false, false);
  const damaged = [
    `{"${MARKER}`,
    `["${MARKER}"]`,
    `{"providers":"${MARKER}"}`,
    `{"providers":{"api":"${KEY}"},"other":"${MARKER}"}`,
  ];
  for (const text of damaged) {
    writeFileSync(file, text);
    assertState(await get(), 'provider_list_keys_damaged', false, false);
  }
  writeFileSync(file, `{"providers":{"another":"${MARKER}"}}`); // another provider's entry does not concern this one
  assertState(await get(), 'provider_needs_key', false, false);
  rmSync(file);
  mkdirSync(file);
  assertState(await get(), 'provider_list_keys_unreadable', false, false);
});

test('with no data folder the current folder is never read', async (t) => {
  const { s, file } = await world(t);
  writeFileSync(file, `{"${MARKER}`);
  const before = process.cwd();
  process.chdir(s.dir);
  t.after(() => process.chdir(before));
  assert.equal(keyFileProblem('', 'api'), undefined);
  assert.equal(keyFileProblem(s.dir, 'api'), 'damaged');
});

test('a command-line provider is not affected by the keys file, and a technical note is never shown as the plain one', async (t) => {
  const { s, add, file, get } = await world(t);
  writeFileSync(file, `{"${MARKER}`);
  s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1','one')").run();
  const check = s.db.prepare('INSERT INTO machine_providers (machine_id, provider_id, ok, checked_at, note_tech, note_plain) VALUES (?,?,?,1,?,?)');
  add('ready', '[]', 'claude-code');
  check.run('m1', 'ready', 1, null, null);
  add('tech', '[]', 'codex-cli');
  check.run('m1', 'tech', 0, 'spawn codex ENOENT', null);
  add('both', '[]', 'gemini-cli');
  check.run('m1', 'both', 0, 'exit 1', 'Sign in again on the computer.');

  const ready = await get('ready');
  assert.equal(ready.connected, true);
  assert.equal(ready.status.code, 'provider_connected');
  assert.deepEqual((await get('tech')).note, { tech: 'spawn codex ENOENT', plain: words('provider_check_failed').plain });
  assert.deepEqual((await get('both')).note, { tech: 'exit 1', plain: 'Sign in again on the computer.' });
});
