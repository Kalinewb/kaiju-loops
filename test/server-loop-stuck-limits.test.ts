// The stuck limits of a loop (same failures in a row, hours in one stage): stored, checked, undoable.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { loopSettingsRoutes } from '../server/routes/loop-settings.ts';
import { Auth } from '../server/auth.ts';
import { SETUP } from '../shared/setup-schema.ts';
import { DEFAULT_STUCK_LIMITS, STUCK_LIMIT_RANGE, readStuckLimits } from '../shared/stuck.ts';
import { undo as undoChange } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
const DAY = 24 * 3600 * 1000;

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
  return { db, ctx, call, undo };
}

const URL = '/api/loops/p1/settings';
const stored = (db: any) => one<any>(db, 'SELECT * FROM loops WHERE project_id=?', 'p1');
const lines = (db: any) => one<{ n: number }>(db, "SELECT count(*) AS n FROM changes WHERE table_name='loop_settings'").n;

test('a new loop has no stored stuck limits', async (t) => {
  const s = await start(t);
  const r = await s.call('GET', URL);
  assert.equal(r.status, 200);
  assert.equal(r.json.values.stuck_failures, null);
  assert.equal(r.json.values.stuck_hours, null);
});

test('changing both limits stores them with one line, and Undo puts both back to unset', async (t) => {
  const s = await start(t);
  const r = await s.call('PATCH', URL, { stuck_failures: 3, stuck_hours: 6 });
  assert.equal(r.status, 200);
  assert.ok(r.headers.get('x-change-id'));
  assert.equal(stored(s.db).stuck_failures, 3);
  assert.equal(stored(s.db).stuck_hours, 6);
  assert.equal(lines(s.db), 1);
  assert.deepEqual(readStuckLimits({ sameFailures: stored(s.db).stuck_failures, stageHours: stored(s.db).stuck_hours }), { sameFailures: 3, stageHours: 6 });
  assert.equal((await s.undo(r)).status, 200);
  assert.equal(stored(s.db).stuck_failures, null);
  assert.equal(stored(s.db).stuck_hours, null);
});

for (const bad of [{ stuck_failures: 1 }, { stuck_failures: 11 }, { stuck_hours: 0 }, { stuck_hours: 73 }, { stuck_hours: 2.5 }]) {
  test(`refused: ${JSON.stringify(bad)}`, async (t) => {
    const s = await start(t);
    const r = await s.call('PATCH', URL, bad);
    assert.equal(r.status, 400);
    assert.ok(typeof r.json.error === 'string' && r.json.error.length > 0);
    assert.equal(r.headers.get('x-change-id'), null);
    assert.equal(stored(s.db).stuck_failures, null);
    assert.equal(stored(s.db).stuck_hours, null);
    assert.equal(lines(s.db), 0);
  });
}

test('the schema fields take their range and defaults from shared/stuck.ts', () => {
  const f = (k: string) => SETUP.loop.fields.find((x) => x.key === k)!;
  assert.equal(f('stuck_failures').validation.min, STUCK_LIMIT_RANGE.sameFailures[0]);
  assert.equal(f('stuck_failures').validation.max, STUCK_LIMIT_RANGE.sameFailures[1]);
  assert.equal(f('stuck_failures').default, DEFAULT_STUCK_LIMITS.sameFailures);
  assert.equal(f('stuck_hours').validation.min, STUCK_LIMIT_RANGE.stageHours[0]);
  assert.equal(f('stuck_hours').validation.max, STUCK_LIMIT_RANGE.stageHours[1]);
  assert.equal(f('stuck_hours').default, DEFAULT_STUCK_LIMITS.stageHours);
});
