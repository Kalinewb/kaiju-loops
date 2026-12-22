// The sample provider runs on no machine, so only the people of sample projects can be given it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects, readSampleMarker } from '../server/engine/sample-projects.ts';
import { addSampleRuns } from '../server/engine/sample-runs.ts';
import { setup } from './helpers/server.ts';

const NOW = Date.UTC(2026, 11, 22, 12);

async function server(t: { after: (f: () => void) => void }) {
  const s = setup();
  t.after(s.close);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const real = made.json.id as string;
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v1','claude-code','Claude',1)").run();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  addSampleRuns(s.db, NOW);
  const sample = readSampleMarker(s.db)!.projects[0];
  const add = (project: string, extra: object = {}) =>
    s.call('POST', `/api/projects/${project}/people`, { name: 'Ada', job_line: 'Builds things', template: 'engineer', ...extra });
  const choices = async (project: string) => (await s.call('GET', `/api/projects/${project}/people`)).json.choices.providers as { value: string; label: string }[];
  const rows = () => s.db.prepare('SELECT * FROM people ORDER BY id').all();
  const lines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  return { ...s, real, sample, add, choices, rows, lines };
}

const claude = { value: 'v1', label: 'Claude' };
const sampleAi = { value: 'sample-ai', label: 'Sample AI' };

test('a real project is not offered the sample provider; a sample project is offered both', async (t) => {
  const s = await server(t);
  assert.deepEqual(await s.choices(s.real), [claude]);
  assert.deepEqual(await s.choices(s.sample), [claude, sampleAi]);
});

test('giving the sample provider to a real person is refused and changes nothing', async (t) => {
  const s = await server(t);
  const id = (await s.add(s.real)).json.id as string;
  const rows = s.rows();
  const lines = s.lines();
  for (const res of [await s.add(s.real, { name: 'Bo', provider_id: 'sample-ai' }), await s.call('PATCH', `/api/people/${id}`, { provider_id: 'sample-ai' })]) {
    assert.equal(res.status, 400);
    assert.equal(res.json.field, 'provider_id');
    assert.match(res.json.error, /^[A-Z].*\.$/);
    assert.doesNotMatch(res.json.error, /sample-ai|provider_id/);
  }
  assert.deepEqual(s.rows(), rows);
  assert.equal(s.lines(), lines);
});

test('a person of a sample project can be given the sample provider', async (t) => {
  const s = await server(t);
  const id = (await s.add(s.sample, { provider_id: 'v1' })).json.id as string;
  const res = await s.call('PATCH', `/api/people/${id}`, { provider_id: 'sample-ai' });
  assert.equal(res.status, 200);
  assert.equal(res.json.providerId, 'sample-ai');
});

test('a real person who already has the sample provider can still be changed, and keeps it', async (t) => {
  const s = await server(t);
  const id = (await s.add(s.real)).json.id as string;
  s.db.prepare("UPDATE people SET provider_id='sample-ai' WHERE id=?").run(id);
  const res = await s.call('PATCH', `/api/people/${id}`, { name: 'Grace' });
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.name, res.json.providerId], ['Grace', 'sample-ai']);
});

test('the marker decides what is sample, not how an id begins', async (t) => {
  const s = await server(t);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('sample-mine','claude-code','Mine',2)").run();
  assert.deepEqual((await s.choices(s.real)).map((p) => p.value).sort(), ['sample-mine', 'v1']);
  assert.equal((await s.add(s.real, { provider_id: 'sample-mine' })).status, 201);
});
