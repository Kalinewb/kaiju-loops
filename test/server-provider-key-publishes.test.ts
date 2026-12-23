// PUT and DELETE /api/providers/:id/key announce 'loops' when the key file really changed, so that a second open screen
// stops saying a key is missing. Nothing else is announced. The keys here are fake.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECRETS_FILE } from '../server/engine/keys.ts';
import { setup } from './helpers/server.ts';

const KEY = 'sk-test-0123456789abcdefXYZ-not-a-real-key';
const NEXT = 'sk-test-second-not-a-real-key';
const PATH = '/api/providers/api1/key';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('api1','openai-compat','Acme',0)").run();
  const seen: unknown[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { seen.push(m); return publish(m); };
  /** Makes the call and returns what it announced. */
  const announced = async (method: 'PUT' | 'DELETE', status: number, path = PATH, key?: string) => {
    seen.length = 0;
    const r = await s.call(method, path, key === undefined ? undefined : { api_key: key });
    assert.equal(r.status, status, `${method} ${path}`);
    for (const k of [KEY, NEXT]) assert.ok(!JSON.stringify(seen).includes(k), 'a message holds the key');
    return [...seen];
  };
  return { s, announced };
}

test('saving, replacing and removing a key announce loops once each', async (t) => {
  const { announced } = await world(t);
  assert.deepEqual(await announced('PUT', 200, PATH, KEY), [{ topic: 'loops' }]);
  assert.deepEqual(await announced('PUT', 200, PATH, NEXT), [{ topic: 'loops' }]);
  assert.deepEqual(await announced('DELETE', 200), [{ topic: 'loops' }]);
});

test('a key that stays as it was and a refusal announce nothing', async (t) => {
  const { s, announced } = await world(t);
  assert.deepEqual(await announced('DELETE', 200), [], 'no key to remove');
  await announced('PUT', 200, PATH, KEY);
  assert.deepEqual(await announced('PUT', 200, PATH, KEY), [], 'the same key again');
  assert.deepEqual(await announced('PUT', 400, PATH, '  '), [], 'an empty key');
  assert.deepEqual(await announced('PUT', 404, '/api/providers/nothing/key', KEY), []);
  assert.deepEqual(await announced('DELETE', 404, '/api/providers/nothing/key'), []);
  writeFileSync(join(s.dir, SECRETS_FILE), '{"providers": broken');
  assert.deepEqual(await announced('PUT', 503, PATH, NEXT), [], 'a damaged key file');
  assert.deepEqual(await announced('DELETE', 503), [], 'a damaged key file');
});
