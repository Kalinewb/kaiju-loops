// The loop settings routes: read and change a loop's preset, goal, finish date and pace; every change can be undone,
// and an Undo never touches the loop's state. Built like the project route tests, plus one case through createApp.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { loopSettingsRoutes } from '../server/routes/loop-settings.ts';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { undo as undoChange } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { clock, joinMachine, makeCtx, one, seedProject, T0 } from './helpers/engine.ts';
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

test('reading: the defaults and the presets to choose from', async (t) => {
  const s = await start(t);
  const r = await s.call('GET', URL);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.values, {
    preset_id: null, goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600, stuck_failures: null, stuck_hours: null,
  });
  assert.deepEqual(r.json.choices.presets.map((p: any) => p.label).sort(), ['Big team', 'Small team']);
  assert.ok(r.json.choices.presets.some((p: any) => p.value === 'small'));
});

test('changing: goal fast with a finish date is stored, the screens are told, one line is written', async (t) => {
  const s = await start(t);
  const finish = T0 + 7 * DAY;
  const r = await s.call('PATCH', URL, { goal: 'fast', finish_by: finish, preset_id: 'big' });
  assert.equal(r.status, 200);
  assert.equal(r.json.values.goal, 'fast');
  assert.equal(r.json.values.finish_by, finish);
  assert.equal(stored(s.db).goal, 'fast');
  assert.equal(stored(s.db).finish_by, finish);
  assert.equal(stored(s.db).preset_id, 'big');
  assert.ok(r.headers.get('x-change-id'));
  assert.deepEqual(s.ctx.seen.at(-1), { topic: 'loops' });
  assert.equal(lines(s.db), 1);
});

test('refusals: a share of 60, an unknown field and an unknown preset are refused in plain words, nothing is stored', async (t) => {
  const s = await start(t);
  const before = stored(s.db);
  for (const body of [{ week_share: 60 }, { nonsense: 1 }, { preset_id: 'nope' }]) {
    const r = await s.call('PATCH', URL, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(typeof r.json.error, 'string');
    assert.ok(r.json.error.length > 0);
    assert.equal(r.headers.get('x-change-id'), null);
  }
  assert.equal((await s.call('PATCH', URL, { week_share: 60 })).json.error, 'Pick one of the choices.');
  assert.deepEqual(stored(s.db), before);
  assert.equal(lines(s.db), 0);
});

test('the same values again change nothing and leave no line', async (t) => {
  const s = await start(t);
  const r = await s.call('PATCH', URL, { goal: 'steady', week_share: 50, engineers_max: 2 });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-change-id'), null);
  assert.equal(lines(s.db), 0);
  const first = await s.call('PATCH', URL, { engineers_max: 4 });
  assert.ok(first.headers.get('x-change-id'));
  const again = await s.call('PATCH', URL, { engineers_max: 4 });
  assert.equal(again.headers.get('x-change-id'), null);
  assert.equal(lines(s.db), 1);
});

test('Undo restores the old goal', async (t) => {
  const s = await start(t);
  const r = await s.call('PATCH', URL, { goal: 'fast', finish_by: T0 + DAY });
  assert.equal((await s.undo(r)).status, 200);
  assert.equal(stored(s.db).goal, 'steady');
  assert.equal(stored(s.db).finish_by, null);
});

test('Undo after the loop was stopped brings back the goal but leaves it stopped', async (t) => {
  const s = await start(t);
  const r = await s.call('PATCH', URL, { goal: 'fast' });
  s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  assert.equal((await s.undo(r)).status, 200);
  assert.equal(stored(s.db).goal, 'steady');
  assert.equal(stored(s.db).state, 'stopped');
});

test('an unknown project answers 404 in plain words', async (t) => {
  const s = await start(t);
  for (const method of ['GET', 'PATCH']) {
    const r = await s.call(method, '/api/loops/nope/settings', method === 'PATCH' ? { goal: 'fast' } : undefined);
    assert.equal(r.status, 404);
    assert.match(r.json.error, /Nothing was changed\.$/);
  }
});

test('the routes are mounted in the app', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = createApp({ db, auth, trustProxy: true });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const made = await app.request('/api/projects', { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ name: 'Notch' }) });
  const id = ((await made.json()) as any).id;
  const r = await app.request(`/api/loops/${id}/settings`, { headers: { ...headers, cookie } });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).values.goal, 'steady');
  assert.equal((await app.request(`/api/loops/${id}/settings`, { headers })).status, 401);
});
