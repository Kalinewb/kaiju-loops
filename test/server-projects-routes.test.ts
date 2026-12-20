// The project routes: list, start a project, change its settings, finish its setup; every change can be undone.
// Built like the Plan's route tests, plus one case through createApp to prove the routes are mounted.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { projectRoutes } from '../server/routes/projects.ts';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { undo as undoChange, undoableTopic } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { clock, joinMachine, makeCtx, one } from './helpers/engine.ts';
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
  projectRoutes(app, ctx);
  // The app's own Undo route does this; the routes under test only write the lines.
  app.post('/api/undo/:changeId', (c) => {
    const done = undoChange(db, c.req.param('changeId'), { actor: c.get('actor'), via: c.get('via') });
    c.header('X-Change-Id', done.changeId);
    return c.json({ ok: true });
  });
  const machine = joinMachine(db).machine_id;
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = { cookie }) => {
    const res = await app.request(path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  const undo = (r: { headers: Headers }) => call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  return { db, ctx, app, call, machine, undo };
}

const REPO = 'https://github.com/example/notch.git';

test('starting a project: with and without a name, and keys that stay unique', async (t) => {
  const s = await start(t);
  const draft = await s.call('POST', '/api/projects', {});
  assert.equal(draft.status, 201);
  assert.equal(draft.json.setup_state, 'setting_up');
  assert.equal(draft.json.values.name, 'New project');
  assert.equal(draft.json.values.repo_url, null);
  assert.deepEqual(draft.json.values.owner_only_paths, []);
  assert.equal(one<{ key: string }>(s.db, 'SELECT key FROM projects WHERE id=?', draft.json.id).key, 'P');
  assert.equal(one<{ state: string }>(s.db, 'SELECT state FROM loops WHERE project_id=?', draft.json.id).state, 'setting_up');
  assert.ok(draft.headers.get('x-change-id'));
  assert.deepEqual(s.ctx.seen.at(-1), { topic: 'loops' });

  const a = await s.call('POST', '/api/projects', { name: 'Kaiju Planner Board', repo_url: REPO });
  const b = await s.call('POST', '/api/projects', { name: 'Kaiju Planner Board' });
  const key = (id: string) => one<{ key: string }>(s.db, 'SELECT key FROM projects WHERE id=?', id).key;
  assert.equal(key(a.json.id), 'KPB');
  assert.equal(key(b.json.id), 'KPB2');
  assert.equal(a.json.values.repo_url, REPO);
  assert.equal((await s.call('POST', '/api/projects', { name: 'Kaiju Planner Board' })).status, 201);
  const d = await s.call('POST', '/api/projects', {});
  assert.equal(key(d.json.id), 'P2');
});

test('starting a project: a bad change is refused in plain words and nothing is made', async (t) => {
  const s = await start(t);
  const r = await s.call('POST', '/api/projects', { machine_id: 'nope' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'Pick one of the choices.');
  assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM projects').n, 0);
});

test('reading the projects: newest first, the stored values, and the machines to choose from', async (t) => {
  const s = await start(t);
  assert.deepEqual((await s.call('GET', '/api/projects')).json, { projects: [], choices: { machines: [{ value: s.machine, label: 'Laptop' }] } });
  const first = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: REPO, owner_only_paths: ['docs/'], machine_id: s.machine });
  s.db.prepare('UPDATE projects SET created_at=1 WHERE id=?').run(first.json.id);
  const second = await s.call('POST', '/api/projects', { name: 'Kaiju' });
  const { projects } = (await s.call('GET', '/api/projects')).json;
  assert.deepEqual(projects.map((p: any) => p.id), [second.json.id, first.json.id]);
  assert.deepEqual(projects[1], {
    id: first.json.id, setup_state: 'setting_up',
    values: { repo_url: REPO, main_branch: 'main', release_branch: null, name: 'Notch', machine_id: s.machine, stage: 'development', owner_only_paths: ['docs/'] },
  });
  assert.deepEqual(Object.keys(projects[1].values).sort(), ['machine_id', 'main_branch', 'name', 'owner_only_paths', 'release_branch', 'repo_url', 'stage']);
});

test('changing a project: only what is sent changes, and bad changes say why', async (t) => {
  const s = await start(t);
  const { id } = (await s.call('POST', '/api/projects', { name: 'Notch', repo_url: REPO })).json;
  const r = await s.call('PATCH', `/api/projects/${id}`, { stage: 'maintained', machine_id: s.machine, release_branch: 'release' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.values, { repo_url: REPO, main_branch: 'main', release_branch: 'release', name: 'Notch', machine_id: s.machine, stage: 'maintained', owner_only_paths: [] });
  const one2 = await s.call('PATCH', `/api/projects/${id}`, { main_branch: 'trunk' });
  assert.equal(one2.json.values.stage, 'maintained');
  assert.equal(one2.json.values.main_branch, 'trunk');
  for (const bad of [{ machine_id: 'nope' }, { name: '   ' }, { repo_url: 'not an address' }, { colour: 'red' }]) {
    const refused = await s.call('PATCH', `/api/projects/${id}`, bad);
    assert.equal(refused.status, 400, JSON.stringify(bad));
    assert.match(refused.json.error, /^[A-Z].*[.]$/);
    assert.doesNotMatch(refused.json.error, /_|\bid\b/);
  }
  assert.equal((await s.call('PATCH', `/api/projects/${id}`, { machine_id: 'nope' })).json.error, 'Pick one of the choices.');
  assert.equal((await s.call('PATCH', `/api/projects/${id}`, { colour: 'red' })).json.error, 'This setting does not exist, so it was not saved.');
  assert.equal(one<{ main_branch: string }>(s.db, 'SELECT main_branch FROM projects WHERE id=?', id).main_branch, 'trunk');
  assert.equal((await s.call('PATCH', '/api/projects/nope', { stage: 'prototype' })).status, 404);
  // Sending what is stored leaves nothing to undo.
  assert.equal((await s.call('PATCH', `/api/projects/${id}`, { stage: 'maintained' })).headers.get('x-change-id'), null);
});

test('finishing setup: needs the code and a name, then is ready; the key follows the name until there are tasks', async (t) => {
  const s = await start(t);
  const draft = (await s.call('POST', '/api/projects', {})).json.id;
  const noRepo = await s.call('POST', `/api/projects/${draft}/finish`);
  assert.equal(noRepo.status, 400);
  assert.match(noRepo.json.error, /where the code is/);
  await s.call('PATCH', `/api/projects/${draft}`, { repo_url: REPO });
  const noName = await s.call('POST', `/api/projects/${draft}/finish`);
  assert.equal(noName.status, 400);
  assert.match(noName.json.error, /name/);
  assert.equal(one<{ setup_state: string }>(s.db, 'SELECT setup_state FROM projects WHERE id=?', draft).setup_state, 'setting_up');
  await s.call('PATCH', `/api/projects/${draft}`, { name: 'Vibe Manager' });
  const done = await s.call('POST', `/api/projects/${draft}/finish`);
  assert.equal(done.status, 200);
  assert.equal(done.json.setup_state, 'ready');
  assert.equal(one<{ key: string }>(s.db, 'SELECT key FROM projects WHERE id=?', draft).key, 'VM');
  assert.equal((await s.call('POST', '/api/projects/nope/finish')).status, 404);

  // With a task, the key stays.
  const other = (await s.call('POST', '/api/projects', { name: 'Old name', repo_url: REPO })).json.id;
  s.db.prepare('INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('ON-1', other, 1, 'T', 1, 1, 1);
  await s.call('PATCH', `/api/projects/${other}`, { name: 'Brand new' });
  await s.call('POST', `/api/projects/${other}/finish`);
  assert.equal(one<{ key: string }>(s.db, 'SELECT key FROM projects WHERE id=?', other).key, 'ON');
});

test('Undo puts back a start, a change and a finish', async (t) => {
  const s = await start(t);
  const created = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: REPO });
  const id = created.json.id;
  const patched = await s.call('PATCH', `/api/projects/${id}`, { stage: 'prototype', owner_only_paths: ['a/'] });
  const finished = await s.call('POST', `/api/projects/${id}/finish`);
  assert.equal(finished.json.setup_state, 'ready');
  assert.equal(undoableTopic('projects'), 'loops');

  assert.equal((await s.undo(finished)).status, 200);
  assert.equal((await s.call('GET', '/api/projects')).json.projects[0].setup_state, 'setting_up');
  assert.equal((await s.undo(patched)).status, 200);
  const back = (await s.call('GET', '/api/projects')).json.projects[0].values;
  assert.equal(back.stage, 'development');
  assert.deepEqual(back.owner_only_paths, []);
  assert.equal(back.name, 'Notch');

  const gone = await s.undo(created);
  assert.equal(gone.status, 200);
  assert.deepEqual((await s.call('GET', '/api/projects')).json.projects, []);
  assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM loops').n, 0);
  // Undoing the Undo starts it again, with its loop.
  assert.equal((await s.call('POST', `/api/undo/${gone.headers.get('x-change-id')}`)).status, 200);
  assert.equal((await s.call('GET', '/api/projects')).json.projects[0].values.name, 'Notch');
  assert.equal(one<{ state: string }>(s.db, 'SELECT state FROM loops WHERE project_id=?', id).state, 'setting_up');
});

test('Undo of a start refuses once the project has work, and loses nothing', async (t) => {
  const s = await start(t);
  const created = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: REPO });
  s.db.prepare('INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('P-1', created.json.id, 1, 'T', 1, 1, 1);
  const r = await s.undo(created);
  assert.equal(r.status, 409);
  assert.match(r.json.error, /goals, ideas or tasks/);
  assert.equal((await s.call('GET', '/api/projects')).json.projects.length, 1);
  assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM loops').n, 1);
});

test('the project routes need a login or a token', async (t) => {
  const s = await start(t);
  for (const [method, path] of [['GET', '/api/projects'], ['POST', '/api/projects'], ['PATCH', '/api/projects/x'], ['POST', '/api/projects/x/finish']]) {
    assert.equal((await s.call(method, path, method === 'GET' ? undefined : {}, {})).status, 401, `${method} ${path}`);
  }
});

test('the whole app serves the project routes', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = createApp({ db, auth, trustProxy: true });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const made = await app.request('/api/projects', { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ name: 'Notch' }) });
  assert.equal(made.status, 201);
  const list = await app.request('/api/projects', { headers: { ...headers, cookie } });
  assert.equal(((await list.json()) as any).projects[0].values.name, 'Notch');
  assert.equal((await app.request('/api/projects', { headers })).status, 401);
});
