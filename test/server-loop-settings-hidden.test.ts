// A finish date or share of the week that the chosen goal hides is refused in plain words, and nothing is stored.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { loopSettingsRoutes } from '../server/routes/loop-settings.ts';
import { Auth } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { clock, joinMachine, makeCtx, one, seedProject, T0 } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const DAY = 24 * 3600 * 1000;
const URL = '/api/loops/p1/settings';

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  loopSettingsRoutes(app, makeCtx(db, clock()));
  seedProject(db, joinMachine(db).machine_id);
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const patch = async (body: unknown) => {
    const res = await app.request(URL, { method: 'PATCH', headers: { ...headers, cookie }, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  return { db, patch };
}

const stored = (db: any) => one<any>(db, 'SELECT * FROM loops WHERE project_id=?', 'p1');
const lines = (db: any) => one<{ n: number }>(db, "SELECT count(*) AS n FROM changes WHERE table_name='loop_settings'").n;
const FINISH = T0 + 30 * DAY;

test('a finish date while the goal is steady is refused and nothing is stored', async (t) => {
  const s = await start(t);
  const before = stored(s.db);
  const r = await s.patch({ finish_by: FINISH });
  assert.equal(r.status, 400);
  assert.equal(r.json.error ?? r.json.message, 'A finish date only applies when the loop goes fast. Nothing was changed.');
  assert.deepEqual(stored(s.db), before);
  assert.equal(lines(s.db), 0);
});

test('a share of the week while the goal is fast is refused and nothing is stored', async (t) => {
  const s = await start(t);
  assert.equal((await s.patch({ goal: 'fast' })).status, 200);
  const before = stored(s.db);
  const count = lines(s.db);
  const r = await s.patch({ week_share: 75 });
  assert.equal(r.status, 400);
  assert.equal(r.json.error ?? r.json.message, 'A share of the week only applies when the loop goes steady. Nothing was changed.');
  assert.deepEqual(stored(s.db), before);
  assert.equal(lines(s.db), count);
});

test('the same values are accepted when the same body switches to the matching goal', async (t) => {
  const s = await start(t);
  assert.equal((await s.patch({ goal: 'fast', finish_by: FINISH })).status, 200);
  assert.equal(stored(s.db).finish_by, FINISH);
  assert.equal((await s.patch({ goal: 'steady', week_share: 75 })).status, 200);
  assert.equal(stored(s.db).week_share, 75);
  assert.equal(stored(s.db).goal, 'steady');
});

test('sending the stored hidden value again is not a change and leaves no undo line', async (t) => {
  const s = await start(t);
  const r = await s.patch({ goal: 'steady', finish_by: null, week_share: 50 });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-change-id'), null);
  assert.equal(lines(s.db), 0);
  assert.equal((await s.patch({ goal: 'fast' })).status, 200);
  const count = lines(s.db);
  const again = await s.patch({ goal: 'fast', week_share: 50 });
  assert.equal(again.status, 200);
  assert.equal(lines(s.db), count);
});

test('the plain sentences hold no field name or jargon', async (t) => {
  const s = await start(t);
  const a = (await s.patch({ finish_by: FINISH })).json;
  await s.patch({ goal: 'fast' });
  const b = (await s.patch({ week_share: 75 })).json;
  for (const j of [a, b]) {
    const text = String(j.error ?? j.message);
    assert.ok(text.endsWith('Nothing was changed.'));
    assert.doesNotMatch(text, /finish_by|week_share|goal|null|json|400|_/i);
  }
});
