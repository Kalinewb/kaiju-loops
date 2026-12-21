// The refusals of the Ask box and the loop settings routes: a status, a code, a technical and a plain wording; nothing is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { askRoutes } from '../server/routes/ask.ts';
import { loopSettingsRoutes } from '../server/routes/loop-settings.ts';
import { Auth } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { validateChange } from '../shared/setup-schema.ts';
import { ASK_SETTINGS_REFUSAL_CODES, words } from '../shared/words.ts';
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
  const ctx = makeCtx(db, clock());
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  loopSettingsRoutes(app, ctx);
  askRoutes(app, ctx);
  seedProject(db, joinMachine(db).machine_id);
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  return { db, call };
}

const stored = (db: any) => one<any>(db, 'SELECT * FROM loops WHERE project_id=?', 'p1');
const changes = (db: any) => one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM changes').n;

function expectRefusal(r: { status: number; json: any }, status: number, code: (typeof ASK_SETTINGS_REFUSAL_CODES)[number]) {
  const w = words(code);
  assert.equal(r.status, status);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
}

test('every Ask and loop settings refusal code has both wordings, and the plain one has no path in it', () => {
  for (const code of ASK_SETTINGS_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech && w.plain && w.tech !== w.plain, code);
    assert.ok(!/[A-Za-z]\/[A-Za-z]/.test(w.plain), code);
  }
});

test('the plain sentences are the ones people already read', () => {
  assert.equal(words('ask_bad_question').plain, 'VibMngr can answer three questions so far: why tasks are waiting, what merged today and what failed today. Nothing was changed.');
  assert.equal(words('loop_finish_hidden').plain, 'A finish date only applies when the loop goes fast. Nothing was changed.');
  assert.equal(words('loop_share_hidden').plain, 'A share of the week only applies when the loop goes steady. Nothing was changed.');
});

test('ASK_SETTINGS_REFUSAL_CODES lists exactly the three codes', () => {
  assert.deepEqual([...ASK_SETTINGS_REFUSAL_CODES], ['ask_bad_question', 'loop_finish_hidden', 'loop_share_hidden']);
});

test('an unknown question is refused with its code and changes nothing', async (t) => {
  const s = await start(t);
  const n = changes(s.db);
  expectRefusal(await s.call('GET', '/api/ask?q=everything'), 400, 'ask_bad_question');
  assert.equal(changes(s.db), n);
});

test('a finish date while the goal is steady, and a share of the week while it is fast, are refused with their codes', async (t) => {
  const s = await start(t);
  let before = stored(s.db);
  let n = changes(s.db);
  expectRefusal(await s.call('PATCH', URL, { finish_by: T0 + 30 * DAY }), 400, 'loop_finish_hidden');
  assert.deepEqual(stored(s.db), before);
  assert.equal(changes(s.db), n);

  assert.equal((await s.call('PATCH', URL, { goal: 'fast' })).status, 200);
  before = stored(s.db); n = changes(s.db);
  expectRefusal(await s.call('PATCH', URL, { week_share: 75 }), 400, 'loop_share_hidden');
  assert.deepEqual(stored(s.db), before);
  assert.equal(changes(s.db), n);
});

test('an invalid value answers with the schema problem: its code, technical and plain wording', async (t) => {
  const s = await start(t);
  const before = stored(s.db);
  const n = changes(s.db);
  const problem = Object.values((validateChange('loop', { week_share: 60 }, { now: T0 }) as { errors: Record<string, { code: string; tech: string; plain: string }> }).errors)[0];
  const r = await s.call('PATCH', URL, { week_share: 60 });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, problem.code);
  assert.equal(r.json.tech, problem.tech);
  assert.equal(r.json.error, problem.plain);
  assert.ok(r.json.code && r.json.tech && r.json.tech !== r.json.error);
  assert.deepEqual(stored(s.db), before);
  assert.equal(changes(s.db), n);
});
