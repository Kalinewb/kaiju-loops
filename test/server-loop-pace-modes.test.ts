// The four pace modes can be chosen through the loop settings route; other goals and the fields they hide are refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { undo as undoChange } from '../server/changes.ts';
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
  app.post('/api/undo/:changeId', (c) => {
    const done = undoChange(db, c.req.param('changeId'), { actor: c.get('actor'), via: c.get('via') });
    return c.json({ ok: !!done }, done ? 200 : 400);
  });
  seedProject(db, joinMachine(db).machine_id);
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const patch = async (body: unknown) => {
    const res = await app.request(URL, { method: 'PATCH', headers: { ...headers, cookie }, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  const undo = (id: string) => app.request(`/api/undo/${id}`, { method: 'POST', headers: { ...headers, cookie } });
  return { db, patch, undo };
}


const stored = (db: any) => one<any>(db, 'SELECT * FROM loops WHERE project_id=?', 'p1');
const lines = (db: any) => one<{ n: number }>(db, "SELECT count(*) AS n FROM changes WHERE table_name='loop_settings'").n;

for (const goal of ['five_hour', 'week', 'half', 'full']) {
  test(`goal ${goal} is accepted, stored, leaves one undo line, and Undo puts steady back`, async (t) => {
    const s = await start(t);
    const r = await s.patch({ goal });
    assert.equal(r.status, 200);
    assert.equal(stored(s.db).goal, goal);
    assert.equal(lines(s.db), 1);
    assert.equal((await s.undo(r.headers.get('x-change-id')!)).status, 200);
    assert.equal(stored(s.db).goal, 'steady');
  });
}

test('an unknown goal is refused and nothing is stored', async (t) => {
  const s = await start(t);
  const before = stored(s.db);
  const r = await s.patch({ goal: 'turbo' });
  assert.equal(r.status, 400);
  assert.deepEqual(stored(s.db), before);
  assert.equal(lines(s.db), 0);
});

test('with the goal "week", a share of the week and a finish date are refused and nothing is stored', async (t) => {
  const s = await start(t);
  assert.equal((await s.patch({ goal: 'week' })).status, 200);
  const before = stored(s.db);
  const count = lines(s.db);
  assert.equal((await s.patch({ week_share: 75 })).status, 400);
  assert.equal((await s.patch({ finish_by: T0 + 30 * 24 * 3600 * 1000 })).status, 400);
  assert.deepEqual(stored(s.db), before);
  assert.equal(lines(s.db), count);
});
