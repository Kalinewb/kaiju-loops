// Who gets what: the assignment rules' routes. Each change is one undo line, and order is the meaning (first match wins).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { ruleRoutes } from '../server/routes/rules.ts';
import { Auth } from '../server/auth.ts';
import { undo } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject, T0 } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const ctx = makeCtx(db, clock());
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  ruleRoutes(app, ctx);
  seedProject(db, joinMachine(db).machine_id);
  db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)').run('p2', 'K', 'Kaiju', T0);
  const add = db.prepare('INSERT INTO people (id, project_id, template, name) VALUES (?,?,?,?)');
  add.run('e1', 'p1', 'engineer', 'Engineer 1'); add.run('r1', 'p1', 'reviewer', 'Reviewer'); add.run('x1', 'p2', 'engineer', 'Other');
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = { cookie }) => {
    const res = await app.request(path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  const rule = (label: string, extra: object = {}) => call('POST', '/api/projects/p1/rules', { match: { area: label }, personId: 'e1', labelTech: `${label} tech`, labelPlain: `${label} plain`, ...extra });
  const labels = async () => (await call('GET', '/api/projects/p1/rules')).json.rules.map((r: any) => r.labelPlain);
  const lines = () => one<{ n: number }>(db, 'SELECT count(*) AS n FROM changes').n;
  return { db, call, rule, labels, lines };
}

test('list follows sort, with each person\'s name; add appends', async (t) => {
  const s = await start(t);
  s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, then_person_id, label_tech, label_plain) VALUES ('b','p1',2,'{}','e1',NULL,'b','b'), ('a','p1',1,'{\"area\":\"database\"}','e1','r1','a','a')").run();
  const first = (await s.call('GET', '/api/projects/p1/rules')).json.rules;
  assert.deepEqual(first.map((r: any) => r.id), ['a', 'b']);
  assert.equal(first[0].person, 'Engineer 1');
  assert.equal(first[0].thenPerson, 'Reviewer');
  assert.deepEqual(first[0].match, { area: 'database' });
  const added = await s.rule('c', { tier: 'strong' });
  assert.equal(added.status, 201);
  assert.equal(added.headers.get('x-change-id'), added.json.changeId);
  assert.deepEqual(await s.labels(), ['a', 'b', 'c plain']);
  assert.equal((await s.call('GET', '/api/projects/K/rules')).json.rules.length, 0);
  assert.equal((await s.call('GET', '/api/projects/nope/rules')).status, 404);
});

test('change: match, person, tier, then-person and labels, with one Undo', async (t) => {
  const s = await start(t);
  const id = (await s.rule('a')).json.id;
  const done = await s.call('PATCH', `/api/rules/${id}`, { match: { kind: 'repair', failedMin: 2 }, personId: 'r1', tier: 'small', thenPersonId: 'e1', labelPlain: 'New words' });
  assert.equal(done.json.note.code, 'rule_changed');
  const r = (await s.call('GET', '/api/projects/p1/rules')).json.rules[0];
  assert.deepEqual([r.match, r.person, r.tier, r.thenPerson, r.labelPlain, r.labelTech], [{ kind: 'repair', failedMin: 2 }, 'Reviewer', 'small', 'Engineer 1', 'New words', 'a tech']);
  assert.equal((await s.call('PATCH', `/api/rules/${id}`, { tier: 'small' })).json.changeId, null);
  undo(s.db, done.json.changeId);
  assert.deepEqual(await s.labels(), ['a plain']);
  assert.equal((await s.call('PATCH', '/api/rules/missing', { tier: 'small' })).status, 404);
});

test('move up and down gives the new order, and one Undo puts it back', async (t) => {
  const s = await start(t);
  const ids = [] as string[];
  for (const l of ['a', 'b', 'c']) ids.push((await s.rule(l)).json.id);
  const up = await s.call('POST', `/api/rules/${ids[2]}/move`, { to: 1 });
  assert.deepEqual(await s.labels(), ['c plain', 'a plain', 'b plain']);
  const down = await s.call('POST', `/api/rules/${ids[2]}/move`, { to: 3 });
  assert.deepEqual(await s.labels(), ['a plain', 'b plain', 'c plain']);
  undo(s.db, down.json.changeId);
  assert.deepEqual(await s.labels(), ['c plain', 'a plain', 'b plain']);
  undo(s.db, up.json.changeId);
  assert.deepEqual(await s.labels(), ['a plain', 'b plain', 'c plain']);
  assert.equal((await s.call('POST', `/api/rules/${ids[0]}/move`, { to: 1 })).json.changeId, null);
  const n = s.lines();
  assert.equal((await s.call('POST', `/api/rules/${ids[0]}/move`, { to: 9 })).status, 400);
  assert.equal(s.lines(), n);
});

test('remove then Undo restores the same row at the same place; a newer change refuses the Undo', async (t) => {
  const s = await start(t);
  const ids = [] as string[];
  for (const l of ['a', 'b', 'c']) ids.push((await s.rule(l, { thenPersonId: 'r1' })).json.id);
  const before = all(s.db, 'SELECT * FROM assign_rules ORDER BY sort');
  const gone = await s.call('DELETE', `/api/rules/${ids[1]}`);
  assert.deepEqual(await s.labels(), ['a plain', 'c plain']);
  undo(s.db, gone.json.changeId);
  assert.deepEqual(all(s.db, 'SELECT * FROM assign_rules ORDER BY sort'), before);

  const edit = await s.call('PATCH', `/api/rules/${ids[0]}`, { labelPlain: 'first edit' });
  await s.call('PATCH', `/api/rules/${ids[0]}`, { labelPlain: 'second edit' });
  const n = s.lines();
  assert.throws(() => undo(s.db, edit.json.changeId), (e: any) => e.status === 409);
  assert.equal(s.lines(), n);
  assert.deepEqual(await s.labels(), ['second edit', 'b plain', 'c plain']);
  assert.equal((await s.call('DELETE', '/api/rules/nope')).status, 404);
});

test('a missing wording or a person of another project is refused and writes nothing', async (t) => {
  const s = await start(t);
  const id = (await s.rule('a')).json.id;
  const n = s.lines();
  for (const extra of [{ labelTech: '' }, { labelPlain: '   ' }, { labelTech: undefined }, { personId: 'x1' }, { thenPersonId: 'x1' }, { personId: 'ghost' }, { tier: 'huge' }, { match: { size: 'XL' } }]) {
    const res = await s.rule('b', extra);
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.match(res.json.error, /Nothing was changed/);
  }
  for (const patch of [{ labelTech: '' }, { labelPlain: ' ' }, { personId: 'x1' }, { thenPersonId: 'x1' }]) {
    assert.equal((await s.call('PATCH', `/api/rules/${id}`, patch)).status, 400, JSON.stringify(patch));
  }
  assert.equal(s.lines(), n);
  assert.deepEqual(await s.labels(), ['a plain']);
});

test('each route is refused without a login', async (t) => {
  const s = await start(t);
  const id = (await s.rule('a')).json.id;
  const n = s.lines();
  for (const [method, path, body] of [
    ['GET', '/api/projects/p1/rules'], ['POST', '/api/projects/p1/rules', {}], ['PATCH', `/api/rules/${id}`, { tier: 'small' }],
    ['POST', `/api/rules/${id}/move`, { to: 1 }], ['DELETE', `/api/rules/${id}`],
  ] as [string, string, object?][]) {
    assert.equal((await s.call(method, path, body, {})).status, 401, `${method} ${path}`);
  }
  assert.equal(s.lines(), n);
});
