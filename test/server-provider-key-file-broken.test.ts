// PUT and DELETE /api/providers/:id/key when the secrets file is damaged, cannot be read or cannot be written: the
// owner is told in plain words that nothing was changed and what to do. The keys here are fake.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE, providerKey } from '../server/engine/keys.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const KEY = 'sk-test-0123456789abcdefXYZ-not-a-real-key';
const MARKER = 'marker-text-inside-the-damaged-file';
const PATH = '/api/providers/api1/key';

type Code = 'provider_keys_unreadable' | 'provider_keys_damaged' | 'provider_keys_not_saved';

async function world(t: TestContext) {
  const s = setup();
  t.after(() => {
    try { chmodSync(s.dir, 0o700); } catch { /* already gone */ }
    s.close();
  });
  await s.login();
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('api1','openai-compat','Acme',0)").run();
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { logged.push(args); });
  const file = join(s.dir, SECRETS_FILE);

  /** Calls the route and checks the whole refusal, and that neither it nor the log holds a key, the file or the folder. */
  const refused = async (method: 'PUT' | 'DELETE', code: Code) => {
    const r = await s.call(method, PATH, method === 'PUT' ? { api_key: KEY } : undefined);
    assert.equal(r.status, 503, method);
    assert.deepEqual(r.json, { error: words(code).plain, code, tech: words(code).tech }, method);
    const said = JSON.stringify(r.json) + logged.map((args) => args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' ')).join('\n');
    for (const secret of [KEY, MARKER, s.dir]) assert.ok(!said.includes(secret), `${method} says ${secret}`);
  };
  return { s, file, refused };
}

test('a damaged secrets file is left as it is, both calls say so, and saving works once it is repaired', async (t) => {
  const { s, file, refused } = await world(t);
  for (const text of [`{"providers": ${MARKER}`, `["${MARKER}"]`, `{"providers":{"api1":"${MARKER}"}}`]) {
    writeFileSync(file, text);
    await refused('PUT', 'provider_keys_damaged');
    await refused('DELETE', 'provider_keys_damaged');
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  writeFileSync(file, '{}');
  const r = await s.call('PUT', PATH, { api_key: KEY });
  assert.equal(r.status, 200);
  assert.equal(providerKey(s.dir, 'api1'), KEY);
});

test('a secrets file that cannot be read is reported as unreadable', async (t) => {
  const { s, file, refused } = await world(t);
  mkdirSync(file);
  await refused('PUT', 'provider_keys_unreadable');
  await refused('DELETE', 'provider_keys_unreadable');
  assert.deepEqual(readdirSync(file), []);
  rmSync(file, { recursive: true });
  assert.equal((await s.call('PUT', PATH, { api_key: KEY })).status, 200);
});

test('a write that fails is reported as not saved, and the earlier file is unchanged', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root can write to any folder');
  const { s, file, refused } = await world(t);
  writeFileSync(file, JSON.stringify({ providers: { api1: { api_key: 'sk-test-earlier-not-a-real-key' } }, note: MARKER }));
  const before = readFileSync(file);
  chmodSync(s.dir, 0o500);
  await refused('PUT', 'provider_keys_not_saved');
  await refused('DELETE', 'provider_keys_not_saved');
  chmodSync(s.dir, 0o700);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(s.dir).filter((n) => n.endsWith('.tmp')), []);
  assert.equal((await s.call('PUT', PATH, { api_key: KEY })).status, 200);
  assert.equal(providerKey(s.dir, 'api1'), KEY);
});
