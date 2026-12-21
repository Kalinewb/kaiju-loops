// Undo of a loop setting whose preset was removed in the meantime says so in plain words and changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { loopSettingsRoutes } from '../server/routes/loop-settings.ts';
import { Auth } from '../server/auth.ts';
import { undo as undoChange } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const ctx = makeCtx(db, clock());
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  loopSettingsRoutes(app, ctx);
  app.post('/api/undo/:changeId', (c) => {
    const done = undoChange(db, c.req.param('changeId'), { actor: c.get('actor'), via: c.get('via') });
    c.header('X-Change-Id', done.changeId);
    return c.json({ ok: true });
  });
  const machine = joinMachine(db).machine_id;
  seedProject(db, machine);
  db.prepare("INSERT INTO presets (id, name) VALUES ('small', 'Small team'), ('big', 'Big team')").run();
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  const undo = (r: { headers: Headers }) => call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  return { db, call, undo };
}

const URL = '/api/loops/p1/settings';
const stored = (db: any) => one<any>(db, 'SELECT * FROM loops WHERE project_id=?', 'p1');
const count = (db: any) => one<{ n: number }>(db, "SELECT count(*) AS n FROM changes WHERE table_name='loop_settings'").n;

test('undo after the preset was removed: a plain 409, nothing changed', async (t) => {
  const s = await start(t);
  assert.equal((await s.call('PATCH', URL, { preset_id: 'small' })).status, 200);
  const change = await s.call('PATCH', URL, { preset_id: 'big' });
  assert.equal(change.status, 200);
  const id = change.headers.get('x-change-id')!;
  s.db.prepare("DELETE FROM presets WHERE id='small'").run();
  const linesBefore = count(s.db);
  const r = await s.undo(change);
  assert.equal(r.status, 409);
  assert.match(r.json.error ?? r.json.message ?? JSON.stringify(r.json), /Nothing was changed\.$/);
  assert.doesNotMatch(JSON.stringify(r.json), /FOREIGN|constraint/i);
  assert.equal(stored(s.db).preset_id, 'big');
  assert.equal(one<any>(s.db, 'SELECT undone_by FROM changes WHERE id=?', id).undone_by, null);
  assert.equal(count(s.db), linesBefore);
});

test('a normal undo with the preset still there puts it back', async (t) => {
  const s = await start(t);
  await s.call('PATCH', URL, { preset_id: 'small' });
  const change = await s.call('PATCH', URL, { preset_id: 'big' });
  const r = await s.undo(change);
  assert.equal(r.status, 200);
  assert.equal(stored(s.db).preset_id, 'small');
});
