// The refusals of the Plan routes carry a code, a technical and a plain wording (AGENTS.md rule 2), through the real routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { planRoutes } from '../server/routes/plan.ts';
import { Auth } from '../server/auth.ts';
import { undo } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { PLAN_REFUSAL_CODES, words } from '../shared/words.ts';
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

function refused(res: { status: number; json: any }, status: number, code: (typeof PLAN_REFUSAL_CODES)[number]) {
  const w = words(code);
  assert.equal(res.status, status);
  assert.equal(res.json.error, w.plain);
  assert.equal(res.json.code, code);
  assert.equal(res.json.tech, w.tech);
}

test('a goal that is gone is refused with plan_no_goal', async (t) => {
  const s = await start(t);
  refused(await s.call('PATCH', '/api/goals/nope', { title: 'x' }), 404, 'plan_no_goal');
});

test('an idea that is gone is refused with plan_no_idea', async (t) => {
  const s = await start(t);
  refused(await s.call('POST', '/api/ideas/nope/drop'), 404, 'plan_no_idea');
});

test('an idea already shaped is refused with plan_idea_done', async (t) => {
  const s = await start(t);
  s.idea('i1');
  assert.equal((await s.call('POST', '/api/ideas/i1/shape')).status, 200);
  refused(await s.call('POST', '/api/ideas/i1/shape'), 409, 'plan_idea_done');
});

test('moving a task that is not queued to the top is refused with plan_not_queued', async (t) => {
  const s = await start(t);
  refused(await s.call('POST', '/api/tasks/nope/top'), 409, 'plan_not_queued');
});

test('shaping an idea with two projects and none chosen is refused with plan_needs_project', async (t) => {
  const s = await start(t);
  s.db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)').run('p2', 'K', 'Kaiju', T0);
  s.idea('i1', null);
  refused(await s.call('POST', '/api/ideas/i1/shape'), 409, 'plan_needs_project');
});

test('shaping an idea with no project at all is refused with plan_no_projects', async (t) => {
  const s = await start(t, { project: false });
  s.idea('i1', null);
  refused(await s.call('POST', '/api/ideas/i1/shape'), 409, 'plan_no_projects');
});

test('deleting a goal that tasks serve is refused with plan_goal_in_use', async (t) => {
  const s = await start(t);
  const added = await s.call('POST', '/api/goals', { title: 'Live board' });
  s.db.prepare("UPDATE tasks SET goal_id=? WHERE id='N-1'").run(added.json.id);
  refused(await s.call('POST', `/api/undo/${added.json.changeId}`), 409, 'plan_goal_in_use');
});

test('changing an idea that already has work is refused with plan_work_started', async (t) => {
  const s = await start(t);
  s.idea('i1');
  const done = await s.call('POST', '/api/ideas/i1/shape');
  s.db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, created_at) VALUES ('j1','role','N-2','p1',?)").run(T0);
  refused(await s.call('POST', `/api/undo/${done.json.changeId}`), 409, 'plan_work_started');
});

test('PLAN_REFUSAL_CODES lists exactly the eight, each with a technical and a plain text that differ', () => {
  assert.deepEqual([...PLAN_REFUSAL_CODES].sort(), ['plan_goal_in_use', 'plan_idea_done', 'plan_needs_project', 'plan_no_goal', 'plan_no_idea', 'plan_no_projects', 'plan_not_queued', 'plan_work_started']);
  for (const code of PLAN_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech.length > 0 && w.plain.length > 0, code);
    assert.notEqual(w.tech, w.plain, code);
  }
});
