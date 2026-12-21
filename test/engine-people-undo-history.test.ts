// Undo of an added person never blanks who made past attempts and model runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  const add = (extra: object = {}) => s.call('POST', '/api/projects/p1/people', { name: 'Ada', job_line: 'Builds things', template: 'engineer', ...extra });
  const people = async () => (await s.call('GET', '/api/projects/p1/people')).json.people as any[];
  const task = () => s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES ('N-1','p1',1,'T','ready',1,'[\"x\"]',1,1)").run();
  const undo = (r: { headers: Headers }) => s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
  return { ...s, add, people, task, undo };
}

for (const working of [true, false]) {
  const who = working ? 'working' : 'resting';
  test(`Undo of an add is refused when a ${who} person has an attempt`, async (t) => {
    const s = await server(t);
    const added = await s.add({ working });
    s.task();
    s.db.prepare("INSERT INTO attempts (id, task_id, n, person_id, started_at) VALUES ('a1','N-1',1,?,1)").run(added.json.id);
    const res = await s.undo(added);
    assert.equal(res.status, 409);
    assert.match(res.json.error, /^This person already has/);
    assert.equal((await s.people()).length, 1);
    assert.equal((s.db.prepare("SELECT person_id FROM attempts WHERE id='a1'").get() as any).person_id, added.json.id);
  });

  test(`Undo of an add is refused when a ${who} person has a model run`, async (t) => {
    const s = await server(t);
    const added = await s.add({ working });
    s.db.prepare("INSERT INTO model_runs (id, project_id, person_id, role, started_at) VALUES ('m1','p1',?,'build',1)").run(added.json.id);
    const res = await s.undo(added);
    assert.equal(res.status, 409);
    assert.match(res.json.error, /^This person already has/);
    assert.equal((await s.people()).length, 1);
    assert.equal((s.db.prepare("SELECT person_id FROM model_runs WHERE id='m1'").get() as any).person_id, added.json.id);
  });
}

test('Undo of an add with no history still removes the person', async (t) => {
  const s = await server(t);
  const added = await s.add();
  assert.equal((await s.undo(added)).status, 200);
  assert.deepEqual(await s.people(), []);
});
