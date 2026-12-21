// The refusals of the Plan routes carry a code, a technical and a plain wording (AGENTS.md rule 2), through the real routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { planRoutes } from '../server/routes/plan.ts';
import { Auth } from '../server/auth.ts';
import { record, undo } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { PLAN_FORM_REFUSAL_CODES, WORD_CODES, words } from '../shared/words.ts';
import { clock, joinMachine, makeCtx, seedProject, T0 } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

async function start(t: TestContext, o: { project?: boolean } = {}) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  planRoutes(app, makeCtx(db, clock()));
  // The undo route lives in the app; the tests need it to reach two of the refusals.
  app.post('/api/undo/:changeId', (c) => {
    const done = undo(db, c.req.param('changeId'), { actor: c.get('actor'), via: c.get('via') });
    return c.json({ ok: true, changeId: done.changeId });
  });
  if (o.project !== false) seedProject(db, joinMachine(db).machine_id);
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() as any };
  };
  const idea = (id: string, project: string | null = 'p1') =>
    db.prepare('INSERT INTO ideas (id, project_id, text, created_at) VALUES (?,?,?,?)').run(id, project, 'An idea', T0);
  return { db, call, idea };
}

type Code = (typeof PLAN_FORM_REFUSAL_CODES)[number] | 'refusal_project_gone' | 'undo_task_was_made';

function refused(res: { status: number; json: any }, status: number, code: Code, params?: Record<string, number>) {
  const w = words(code, params);
  assert.equal(res.status, status);
  assert.equal(res.json.error, w.plain);
  assert.equal(res.json.code, code);
  assert.equal(res.json.tech, w.tech);
}

test('an empty goal title is refused with plan_goal_no_title', async (t) => {
  const s = await start(t);
  refused(await s.call('POST', '/api/goals', { title: '   ' }), 400, 'plan_goal_no_title');
});

test('a goal title of 201 characters is refused with plan_goal_title_long and the limit', async (t) => {
  const s = await start(t);
  const res = await s.call('POST', '/api/goals', { title: 'x'.repeat(201) });
  refused(res, 400, 'plan_goal_title_long', { limit: 200 });
  assert.match(res.json.error, /200 characters/);
});

test('a move with dir sideways is refused with plan_bad_direction', async (t) => {
  const s = await start(t);
  const added = await s.call('POST', '/api/goals', { title: 'Live board' });
  refused(await s.call('POST', `/api/goals/${added.json.id}/move`, { dir: 'sideways' }), 400, 'plan_bad_direction');
});

test('a plan read for an unknown project is refused with refusal_project_gone', async (t) => {
  const s = await start(t);
  refused(await s.call('GET', '/api/queue?project=nope'), 404, 'refusal_project_gone');
});

test('Undo of a task that a change made is refused with undo_task_was_made', async (t) => {
  const s = await start(t);
  const row = s.db.prepare("SELECT * FROM tasks WHERE id='N-1'").get() as Record<string, unknown>;
  const made = record(s.db, { actor: 'system', via: 'engine', table: 'tasks', rowId: 'N-1', before: null, after: row });
  refused(await s.call('POST', `/api/undo/${made}`), 409, 'undo_task_was_made');
});

test('PLAN_FORM_REFUSAL_CODES lists the three form codes, each with differing tech and plain text', () => {
  assert.deepEqual([...PLAN_FORM_REFUSAL_CODES], ['plan_goal_no_title', 'plan_goal_title_long', 'plan_bad_direction']);
  for (const code of [...PLAN_FORM_REFUSAL_CODES, 'undo_task_was_made'] as const) {
    assert.ok((WORD_CODES as readonly string[]).includes(code), code);
    const w = words(code, { limit: 200 });
    assert.ok(w.tech.length > 0 && w.plain.length > 0, code);
    assert.notEqual(w.tech, w.plain, code);
  }
});
