// Renaming a person renames them in the wordings of "Who gets what", under the same one Undo.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { peopleRoutes } from '../server/routes/people.ts';
import { Auth } from '../server/auth.ts';
import { undo } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { clock, joinMachine, makeCtx, one, seedProject, T0 } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

async function start(t: TestContext) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const ctx = makeCtx(db, clock());
  const published: string[] = [];
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  peopleRoutes(app, { db: ctx.db, publish: (m) => { published.push(m.topic); } });
  seedProject(db, joinMachine(db).machine_id);
  db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)').run('p2', 'K', 'Kaiju', T0);
  const person = db.prepare('INSERT INTO people (id, project_id, template, name) VALUES (?,?,?,?)');
  for (const [id, project, name] of [['ada', 'p1', 'Ada'], ['adam', 'p1', 'Adam'], ['ada2', 'p1', 'Ada 2'], ['idle', 'p1', 'Idle'], ['other', 'p2', 'Ada']]) person.run(id, project, 'engineer', name);
  const insert = db.prepare('INSERT INTO assign_rules (id, project_id, sort, match, person_id, then_person_id, label_tech, label_plain) VALUES (?,?,?,?,?,?,?,?)');
  const rule = (id: string, who: string, then: string | null, plain: string, tech: string, project = 'p1') => insert.run(id, project, 1, '{}', who, then, tech, plain);
  const wordings = (id: string) => {
    const r = one<{ label_plain: string; label_tech: string }>(db, 'SELECT label_plain, label_tech FROM assign_rules WHERE id=?', id);
    return [r.label_plain, r.label_tech];
  };
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const patch = async (id: string, body: object) => {
    const res = await app.request(`/api/people/${id}`, { method: 'PATCH', headers: { ...headers, cookie }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    return res.headers.get('x-change-id');
  };
  const name = (id: string) => one<{ name: string }>(db, 'SELECT name FROM people WHERE id=?', id).name;
  const lines = () => one<{ n: number }>(db, 'SELECT count(*) AS n FROM changes').n;
  return { db, rule, wordings, patch, name, lines, published };
}

test('both wordings follow for the person and the second person, with one Undo that can be redone', async (t) => {
  const s = await start(t);
  s.rule('first', 'ada', null, 'Work in Ada → Ada on a stronger setting', 'area Ada → Ada (strong)');
  s.rule('second', 'adam', 'ada', 'Everything else → Adam, then Ada', 'any → Adam, then Ada');
  s.rule('both', 'ada', 'adam', 'Everything else → Ada, then Adam', 'any → Ada (small), then Adam');
  const before = ['first', 'second', 'both'].map(s.wordings);
  const after = [
    ['Work in Ada → Grace on a stronger setting', 'area Ada → Grace (strong)'],
    ['Everything else → Adam, then Grace', 'any → Adam, then Grace'],
    ['Everything else → Grace, then Adam', 'any → Grace (small), then Adam'],
  ];
  const changeId = await s.patch('ada', { name: 'Grace' });
  assert.deepEqual(['first', 'second', 'both'].map(s.wordings), after);
  assert.equal(s.lines(), 1);
  assert.deepEqual(s.published, ['loops']);

  const undone = undo(s.db, changeId!);
  assert.equal(s.name('ada'), 'Ada');
  assert.deepEqual(['first', 'second', 'both'].map(s.wordings), before);

  undo(s.db, undone.changeId);
  assert.equal(s.name('ada'), 'Grace');
  assert.deepEqual(['first', 'second', 'both'].map(s.wordings), after);
});

test('only the renamed person, only after the arrow, only in their project', async (t) => {
  const s = await start(t);
  s.rule('adam', 'adam', null, 'Work in Ada → Adam', 'Ada → Adam');
  s.rule('longer', 'ada', 'ada2', 'Everything else → Ada, then Ada 2', 'any → Ada, then Ada 2');
  s.rule('numbered', 'ada2', 'ada', 'Everything else → Ada 2, then Ada', 'any → Ada 2 (strong), then Ada');
  s.rule('own', 'ada', null, 'Ada takes the rest', 'Ada → next free');
  s.rule('far', 'other', null, 'Everything else → Ada', 'any → Ada', 'p2');
  await s.patch('ada', { name: 'Grace' });
  assert.deepEqual(s.wordings('adam'), ['Work in Ada → Adam', 'Ada → Adam']);
  assert.deepEqual(s.wordings('longer'), ['Everything else → Grace, then Ada 2', 'any → Grace, then Ada 2']);
  assert.deepEqual(s.wordings('numbered'), ['Everything else → Ada 2, then Grace', 'any → Ada 2 (strong), then Grace']);
  assert.deepEqual(s.wordings('own'), ['Ada takes the rest', 'Ada → next free']);
  assert.deepEqual(s.wordings('far'), ['Everything else → Ada', 'any → Ada']);
});

test('a rule changed since the rename refuses the Undo, and nothing is put back', async (t) => {
  const s = await start(t);
  s.rule('r', 'ada', null, 'Everything else → Ada', 'any → Ada');
  const changeId = await s.patch('ada', { name: 'Grace' });
  s.db.prepare("UPDATE assign_rules SET label_plain='Mine' WHERE id='r'").run();
  assert.throws(() => undo(s.db, changeId!));
  assert.equal(s.name('ada'), 'Grace');
  assert.deepEqual(s.wordings('r'), ['Mine', 'any → Grace']);
});

test('the same name records nothing; a person in no rule is renamed as before', async (t) => {
  const s = await start(t);
  s.rule('r', 'ada', null, 'Everything else → Ada', 'any → Ada');
  assert.equal(await s.patch('ada', { name: 'Ada' }), null);
  assert.equal(s.lines(), 0);
  const changeId = await s.patch('idle', { name: 'Busy' });
  assert.equal(one<{ table_name: string }>(s.db, 'SELECT table_name FROM changes').table_name, 'people');
  undo(s.db, changeId!);
  assert.equal(s.name('idle'), 'Idle');
  assert.deepEqual(s.wordings('r'), ['Everything else → Ada', 'any → Ada']);
});
