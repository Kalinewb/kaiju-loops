// The people of a loop: list, add, change, rest, and Undo. Each change is one undo line and one message to the screens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultsOf, validateChange } from '../shared/setup-schema.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1), ('p2','K','Kaiju',1)").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','Claude',1)").run();
  const lines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  const people = async (p = 'p1') => (await s.call('GET', `/api/projects/${p}/people`)).json.people as any[];
  const add = (extra: object = {}) => s.call('POST', '/api/projects/p1/people', { name: 'Ada', job_line: 'Builds things', template: 'engineer', ...extra });
  return { ...s, seen, lines, people, add };
}

const plainOf = (kind: string, change: object) => {
  const r = validateChange('person', change, { choices: { providers: [{ value: 'v1', label: 'Claude' }] } });
  assert.equal(r.ok, false);
  return Object.values((r as any).errors as Record<string, { plain: string }>)[0].plain;
};

test('list follows sort then rowid, with every field', async (t) => {
  const s = await server(t);
  const ins = s.db.prepare('INSERT INTO people (id, project_id, template, name, job_line, sort, working, provider_id, runs_arg, spend_share) VALUES (?,?,?,?,?,?,?,?,?,?)');
  ins.run('b', 'p1', 'reviewer', 'Bo', 'Reviews', 2, 0, 'v1', 7, 10);
  ins.run('a', 'p1', 'engineer', 'Al', 'Builds', 1, 1, null, null, 5);
  ins.run('c', 'p1', 'qa-tester', 'Cy', 'Tests', 2, 1, null, null, 2);
  ins.run('x', 'p2', 'engineer', 'Other', 'Elsewhere', 1, 1, null, null, 5);
  const res = await s.call('GET', '/api/projects/N/people');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.people.map((p: any) => p.id), ['a', 'b', 'c']);
  assert.deepEqual(res.json.people[1], {
    id: 'b', template: 'reviewer', name: 'Bo', jobLine: 'Reviews', instructions: '', may: 'read', runs: 'always', runsArg: 7, providerId: 'v1',
    modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 10, count: 1, working: false, sort: 2,
  });
  assert.deepEqual(res.json.choices, { providers: [{ value: 'v1', label: 'Claude' }] });
  assert.equal((await s.call('GET', '/api/projects/nope/people')).status, 404);
});

test('add with only a name, job and template fills the schema defaults and appends', async (t) => {
  const s = await server(t);
  const first = await s.add();
  assert.equal(first.status, 201);
  assert.ok(first.headers.get('x-change-id'));
  const d = defaultsOf('person');
  assert.deepEqual(first.json, {
    id: first.json.id, template: 'engineer', name: 'Ada', jobLine: 'Builds things', instructions: d.instructions, may: d.may, runs: d.runs, runsArg: d.runs_arg,
    providerId: null, modelTier: d.model_tier, modelId: null, effort: d.effort, spendShare: d.spend_share, count: d.count, working: true, sort: 1,
  });
  const second = await s.add({ name: 'Bo', spend_share: 10, working: false, provider_id: 'v1' });
  assert.equal(second.json.sort, 2);
  assert.deepEqual([second.json.spendShare, second.json.working, second.json.providerId], [10, false, 'v1']);
  assert.deepEqual((await s.people()).map((p) => p.name), ['Ada', 'Bo']);
  assert.deepEqual(s.seen, [{ topic: 'loops' }, { topic: 'loops' }]);
  assert.equal((await s.call('POST', '/api/projects/nope/people', { name: 'x', job_line: 'y' })).status, 404);
});

test('what the schema refuses is a 400 in its plain words, and nothing is stored or logged', async (t) => {
  const s = await server(t);
  const id = (await s.add()).json.id;
  const n = s.lines();
  s.seen.length = 0;
  const bad: object[] = [
    { template: 'wizard' }, { may: 'everything' }, { runs: 'never' }, { spend_share: 3 }, { count: 0 }, { provider_id: 'ghost' },
    { name: '' }, { name: '   ' }, { job_line: '' },
  ];
  for (const b of bad) {
    const post = await s.add(b);
    assert.equal(post.status, 400, JSON.stringify(b));
    assert.equal(post.json.error, plainOf('person', b), JSON.stringify(b));
    const patch = await s.call('PATCH', `/api/people/${id}`, b);
    assert.equal(patch.status, 400, JSON.stringify(b));
    assert.equal(patch.json.error, plainOf('person', b));
  }
  const missing = await s.call('POST', '/api/projects/p1/people', { template: 'engineer', job_line: 'x' });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, plainOf('person', { name: '' }));
  assert.equal((await s.call('POST', '/api/projects/p1/people', { name: 'x' })).status, 400);
  assert.equal((await s.call('POST', '/api/projects/p1/people', { name: 'x', job_line: 'y', colour: 'red' })).status, 400);
  assert.equal(s.lines(), n);
  assert.equal((await s.people()).length, 1);
  assert.deepEqual(s.seen, []);
});

test('change touches only the sent keys; resting keeps the row; the same change leaves no line', async (t) => {
  const s = await server(t);
  const id = (await s.add({ instructions: 'Be careful' })).json.id;
  const done = await s.call('PATCH', `/api/people/${id}`, { name: 'Ada L', may: 'code' });
  assert.equal(done.status, 200);
  assert.equal(done.headers.get('x-change-id') !== null, true);
  assert.deepEqual([done.json.name, done.json.may, done.json.jobLine, done.json.instructions], ['Ada L', 'code', 'Builds things', 'Be careful']);
  const rest = await s.call('PATCH', `/api/people/${id}`, { working: false });
  assert.equal(rest.json.working, false);
  assert.equal((await s.people()).length, 1);
  const n = s.lines();
  s.seen.length = 0;
  const same = await s.call('PATCH', `/api/people/${id}`, { working: false, name: 'Ada L' });
  assert.equal(same.status, 200);
  assert.equal(same.headers.get('x-change-id'), null);
  assert.equal(s.lines(), n);
  assert.deepEqual(s.seen, []);
  const missing = await s.call('PATCH', '/api/people/ghost', { name: 'x' });
  assert.equal(missing.status, 404);
  assert.match(missing.json.error, /Nothing was changed/);
  assert.equal((await s.call('DELETE', `/api/people/${id}`)).status, 404);
});

test('Undo of an add removes the person; Undo of a change puts the old values back', async (t) => {
  const s = await server(t);
  const added = await s.add();
  const id = added.json.id;
  const changed = await s.call('PATCH', `/api/people/${id}`, { name: 'New', working: false, spend_share: 2 });
  s.seen.length = 0;
  assert.equal((await s.call('POST', `/api/undo/${changed.headers.get('x-change-id')}`)).status, 200);
  const back = (await s.people())[0];
  assert.deepEqual([back.name, back.working, back.spendShare], ['Ada', true, 5]);
  assert.equal((await s.call('POST', `/api/undo/${added.headers.get('x-change-id')}`)).status, 200);
  assert.deepEqual(await s.people(), []);
  assert.deepEqual(s.seen, [{ topic: 'loops' }, { topic: 'loops' }]);
});

test('Undo of an add is refused when a task or a rule already points to the person', async (t) => {
  const s = await server(t);
  const added = await s.add();
  const id = added.json.id;
  s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, assignee_person_id, created_at, updated_at) VALUES ('N-1','p1',1,'T','ready',1,'[\"x\"]',?,1,1)").run(id);
  const n = s.lines();
  const refused = await s.call('POST', `/api/undo/${added.headers.get('x-change-id')}`);
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /Nothing was changed/);
  assert.equal(s.lines(), n);
  assert.equal((await s.people()).length, 1);

  const other = await s.add({ name: 'Bo' });
  s.db.prepare("INSERT INTO assign_rules (id, project_id, sort, match, person_id, label_tech, label_plain) VALUES ('r','p1',1,'{}',?,'t','p')").run(other.json.id);
  assert.equal((await s.call('POST', `/api/undo/${other.headers.get('x-change-id')}`)).status, 409);
  assert.equal((await s.people()).length, 2);
});

test('a token that may only look can list but not add or change', async (t) => {
  const s = await server(t);
  const id = (await s.add()).json.id;
  const token = await s.makeToken('read');
  const n = s.lines();
  assert.equal((await s.withToken(token, 'GET', '/api/projects/p1/people')).status, 200);
  assert.equal((await s.withToken(token, 'POST', '/api/projects/p1/people', { name: 'x', job_line: 'y' })).status, 403);
  assert.equal((await s.withToken(token, 'PATCH', `/api/people/${id}`, { name: 'x' })).status, 403);
  assert.equal(s.lines(), n);
  assert.equal((await s.people())[0].name, 'Ada');
});
