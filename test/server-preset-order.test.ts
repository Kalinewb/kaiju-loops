// The teams on the Loop page: the built-in ones in their own order, then the owner's by name, with the usual one marked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { loopSettingsRoutes } from '../server/routes/loop-settings.ts';
import { Auth } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { BUILTIN_PRESETS } from '../shared/presets.ts';
import type { Option } from '../shared/setup-schema.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };

test('built-in teams come first in their own order, then the owner\'s by name; one is suggested and all can be chosen', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  loopSettingsRoutes(app, makeCtx(db, clock()));
  seedProject(db, joinMachine(db).machine_id);
  seedPresets(db);
  const ins = db.prepare('INSERT INTO presets (id, name, line, people) VALUES (?, ?, ?, ?)');
  ins.run('z', 'Aardvarks', '', '[]');
  ins.run('a', 'Zebras', '', '[]');
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const url = '/api/loops/p1/settings';
  const list = ((await (await app.request(url, { headers: { ...headers, cookie } })).json()) as { choices: { presets: Option[] } }).choices.presets;

  assert.equal(BUILTIN_PRESETS.length, 7);
  assert.deepEqual(list.map((p) => p.value), [...BUILTIN_PRESETS.map((p) => p.id), 'z', 'a']);
  assert.deepEqual(list.filter((p) => p.suggested).map((p) => p.value), ['product-team']);

  for (const p of list) {
    const res = await app.request(url, { method: 'PATCH', headers: { ...headers, cookie }, body: JSON.stringify({ preset_id: p.value }) });
    assert.equal(res.status, 200, String(p.value));
  }
});
