// GET /api/project-loops/:id/people: the people of one loop, for its row on a project's page.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { words } from '../shared/words.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function server(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db);
  const project = async (name: string) => {
    const made = await s.call('POST', '/api/projects', { name, repo_url: 'https://github.com/example/x.git', machine_id: machine.machine_id });
    assert.equal(made.status, 201);
    assert.equal((await s.call('POST', `/api/projects/${made.json.id}/finish`)).status, 200);
    return made.json.id as string;
  };
  const loop = async (p: string, name: string, people: { template: string; count: number }[]) => {
    const made = await s.call('POST', `/api/projects/${p}/loops`, { name, job: 'maintain', people });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return made.json.id as string;
  };
  const of = async (id: string) => {
    const r = await s.call('GET', `/api/project-loops/${id}/people`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as { people: any[]; choices: { providers: unknown[] } };
  };
  const ids = (sql: string, ...args: string[]) => (s.db.prepare(sql).all(...args) as { id: string }[]).map((r) => r.id);
  const stored = (id: string) => ({ ...one<Record<string, unknown>>(s.db, 'SELECT * FROM people WHERE id=?', id) });
  return { ...s, machine, project, loop, of, ids, stored };
}

const ONE = [{ template: 'engineer', count: 1 }];

test('only that loop\'s people come, also when another loop has a person with the same job', async (t) => {
  const s = await server(t);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','Claude',1)").run();
  const p = await s.project('Notch'), other = await s.project('Kaiju');
  const first = await s.loop(p, 'Tidy up', [{ template: 'engineer', count: 2 }, { template: 'reviewer', count: 1 }]);
  const second = await s.loop(p, 'Keep fresh', ONE);
  await s.loop(other, 'Tidy up', ONE);

  const got = await s.of(first);
  assert.deepEqual(got.people.map((x) => [x.template, x.count]), [['engineer', 2], ['reviewer', 1]]);
  assert.deepEqual(got.people.map((x) => x.id), s.ids('SELECT id FROM people WHERE loop_id=? ORDER BY sort, rowid', first));
  assert.deepEqual(got.choices, { providers: [{ value: 'v1', label: 'Claude' }] });
  const next = await s.of(second);
  assert.deepEqual(next.people.map((x) => x.template), ['engineer']);
  assert.equal(got.people.some((x) => x.id === next.people[0].id), false);

  // The same shape, and the same order by `sort`, as the project's own list.
  const all = (await s.call('GET', `/api/projects/${p}/people`)).json.people as any[];
  assert.deepEqual(Object.keys(got.people[0]), Object.keys(all[0]));
  s.db.prepare("UPDATE people SET sort=0 WHERE loop_id=? AND template='reviewer'").run(first);
  assert.deepEqual((await s.of(first)).people.map((x) => x.template), ['reviewer', 'engineer']);
});

test('the Build loop\'s address gives those with no loop too, and nobody of another loop', async (t) => {
  const s = await server(t);
  const p = await s.project('Notch');
  const added = await s.loop(p, 'Tidy up', ONE);
  const ada = await s.call('POST', `/api/projects/${p}/people`, { name: 'Ada', job_line: 'Builds things', template: 'engineer' });
  assert.equal(ada.status, 201);
  s.db.prepare('UPDATE people SET loop_id=NULL WHERE id=?').run(ada.json.id);

  const got = (await s.of(p)).people.map((x) => x.id);
  assert.ok(got.includes(ada.json.id));
  assert.deepEqual(got, s.ids('SELECT id FROM people WHERE project_id=?1 AND (loop_id IS NULL OR loop_id=?1) ORDER BY sort, rowid', p));
  assert.equal((await s.of(added)).people.some((x) => x.id === ada.json.id), false);
});

test('an id that no loop has is refused with its code and both wordings', async (t) => {
  const s = await server(t);
  const p = await s.project('Notch');
  const gone = await s.loop(p, 'Tidy up', ONE);
  assert.equal((await s.call('DELETE', `/api/project-loops/${gone}`)).status, 200);
  for (const id of [gone, 'nope']) {
    const r = await s.call('GET', `/api/project-loops/${id}/people`);
    assert.equal(r.status, 404, id);
    assert.deepEqual([r.json.code, r.json.tech, r.json.error], ['loop_gone', words('loop_gone').tech, words('loop_gone').plain]);
  }
});

test('a read token may read it and a runner token may not', async (t) => {
  const s = await server(t);
  const p = await s.project('Notch');
  const path = `/api/project-loops/${await s.loop(p, 'Tidy up', ONE)}/people`;
  const read = await s.withToken(await s.makeToken('read'), 'GET', path);
  assert.equal(read.status, 200);
  assert.equal(read.json.people.length, 1);
  const runner = await s.withToken(s.machine.token, 'GET', path);
  assert.ok(runner.status === 401 || runner.status === 403, `got ${runner.status}`);
  assert.equal(runner.json.people, undefined);
});

test('a change of such a person changes only them, keeps them in their loop and can be undone', async (t) => {
  const s = await server(t);
  const p = await s.project('Notch');
  const loop = await s.loop(p, 'Tidy up', ONE);
  await s.loop(p, 'Keep fresh', ONE);
  const id = (await s.of(loop)).people[0].id as string;
  const everybody = () => s.ids('SELECT id FROM people ORDER BY id').filter((x) => x !== id).map(s.stored);
  const before = s.stored(id), others = everybody();

  const r = await s.call('PATCH', `/api/people/${id}`, { instructions: 'Keep it small.', effort: 'high', working: false });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(s.stored(id), { ...before, instructions: 'Keep it small.', effort: 'high', working: 0 });
  assert.equal(s.stored(id).loop_id, loop);
  assert.deepEqual(everybody(), others);
  assert.deepEqual((await s.of(loop)).people.map((x) => [x.id, x.working]), [[id, false]]);

  assert.equal((await s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`)).status, 200);
  assert.deepEqual(s.stored(id), before);
  assert.deepEqual(everybody(), others);
});
