// GET, POST and DELETE /api/sample: the owner fills the sample data and takes all of it away, and only the owner can.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { fillSampleData, recordSampleChoice, removeSampleData } from '../server/engine/sample.ts';
import type { StreamMessage } from '../shared/api.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const TOPICS = ['events', 'loops', 'machines', 'plan', 'questions', 'tasks'];

const tables = (db: DatabaseSync) => all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((t) => t.name);
const counts = (db: DatabaseSync) => Object.fromEntries(tables(db).map((t) => [t, one<{ n: number }>(db, `SELECT count(*) AS n FROM "${t}"`).n]));
const sampleTasks = (db: DatabaseSync) => one<{ n: number }>(db, "SELECT count(*) AS n FROM tasks WHERE project_id LIKE 'sample-%'").n;

/** A server with the owner signed in, the built-in presets there, and every message to the open screens kept. */
async function served(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  seedPresets(s.db);
  const told: StreamMessage['topic'][] = [];
  s.hub.publish = (m) => told.push(m.topic);
  /** The topics told since the last time this was asked. */
  const heard = () => told.splice(0).sort();
  return { s, heard };
}

test('an empty install has no sample data', async (t) => {
  const { s } = await served(t);
  const r = await s.call('GET', '/api/sample');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { present: false, projects: 0 });
});

test('filling says what was added, tells the open screens and offers no Undo', async (t) => {
  const { s, heard } = await served(t);
  const r = await s.call('POST', '/api/sample');
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const tasks = sampleTasks(s.db);
  assert.ok(tasks > 0);
  assert.deepEqual(r.json, { projects: 3, tasks, note: words('sample_filled', { n: 3, count: tasks }) });
  assert.equal(r.json.note.plain, `Sample data was added: 3 projects and ${tasks} tasks.`);
  assert.equal(r.headers.get('x-change-id'), null);
  assert.deepEqual(heard(), TOPICS);
  assert.deepEqual((await s.call('GET', '/api/sample')).json, {
    present: true, projects: 3,
    list: [
      { id: 'sample-northwind-shop', name: 'Northwind Shop' },
      { id: 'sample-ledger-api', name: 'Ledger API' },
      { id: 'sample-pocket-notes', name: 'Pocket Notes' },
    ],
  });
});

test('after a fill, Now, Plan, Insights and the meters answer with data', async (t) => {
  const { s } = await served(t);
  assert.equal((await s.call('POST', '/api/sample')).status, 201);
  const get = async (path: string) => {
    const r = await s.call('GET', path);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const now = await get(`/api/now?since=${new Date(NOW).setHours(0, 0, 0, 0)}`);
  assert.equal(now.projects, 3);
  assert.ok(now.cards.length > 0 && now.moves.length > 0);
  const plan = await get('/api/plan');
  assert.ok(plan.goals.length > 0 && plan.ideas.length > 0);
  const { data, testRuns } = await get('/api/insights');
  assert.ok(data.merged.total > 0 && testRuns.length > 0);
  for (const chart of ['merged', 'share', 'cost', 'unmerged', 'time', 'perDay', 'failures', 'spend']) {
    assert.ok(data[chart].projects.length > 0, `Insights has nothing for ${chart}`);
  }
  const meters = await get('/api/meters');
  assert.ok(meters.week && meters.fiveHour);
});

test('a second fill is refused and changes nothing', async (t) => {
  const { s, heard } = await served(t);
  await s.call('POST', '/api/sample');
  heard();
  const before = counts(s.db);
  const r = await s.call('POST', '/api/sample');
  const w = words('sample_present');
  assert.equal(r.status, 409);
  assert.deepEqual(r.json, { error: w.plain, code: 'sample_present', tech: w.tech });
  assert.deepEqual(counts(s.db), before);
  assert.deepEqual(heard(), []);
});

test('removing takes every sample row and keeps a real project; filling again works', async (t) => {
  const { s, heard } = await served(t);
  seedProject(s.db, joinMachine(s.db).machine_id);
  recordSampleChoice(s.db); // stays after a removal, so it is part of what is compared
  const before = counts(s.db);
  for (const round of [1, 2]) {
    assert.equal((await s.call('POST', '/api/sample')).status, 201, `fill ${round}`);
    const tasks = sampleTasks(s.db);
    heard();
    const r = await s.call('DELETE', '/api/sample');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { projects: 3, tasks });
    assert.equal(r.headers.get('x-change-id'), null);
    assert.deepEqual(heard(), TOPICS);
    assert.deepEqual(counts(s.db), before, `removal ${round}`);
  }
  assert.deepEqual(all<{ id: string }>(s.db, 'SELECT id FROM projects').map((p) => p.id), ['p1']);
  assert.deepEqual(all<{ id: string }>(s.db, 'SELECT id FROM tasks').map((p) => p.id), ['N-1']);
  assert.deepEqual((await s.call('GET', '/api/sample')).json, { present: false, projects: 0 });
});

test('removing when there is no sample data counts nothing and tells nobody', async (t) => {
  const { s, heard } = await served(t);
  const before = counts(s.db);
  const r = await s.call('DELETE', '/api/sample');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { projects: 0, tasks: 0 });
  assert.deepEqual(counts(s.db), before);
  assert.deepEqual(heard(), []);
});

test('a read or an operate token may look, but not fill or remove', async (t) => {
  const { s, heard } = await served(t);
  const tokens = { read: await s.makeToken('read'), operate: await s.makeToken('operate') };
  for (const present of [false, true]) {
    if (present) assert.equal((await s.call('POST', '/api/sample')).status, 201);
    heard();
    const before = counts(s.db);
    for (const [scope, token] of Object.entries(tokens)) {
      assert.equal((await s.withToken(token, 'GET', '/api/sample')).json.present, present);
      for (const method of ['POST', 'DELETE']) {
        const r = await s.withToken(token, method, '/api/sample');
        assert.equal(r.status, 403, `${scope} ${method}: ${JSON.stringify(r.json)}`);
        // A read token is stopped before the route; an operate token by the route, in the product's words.
        if (scope === 'operate') assert.deepEqual([r.json.code, r.json.error], ['sample_owner_only', words('sample_owner_only').plain]);
      }
    }
    assert.deepEqual(counts(s.db), before);
    assert.deepEqual(heard(), []);
  }
});

test('a full token may fill and remove', async (t) => {
  const { s } = await served(t);
  const token = await s.makeToken('full');
  assert.equal((await s.withToken(token, 'POST', '/api/sample')).status, 201);
  assert.equal((await s.withToken(token, 'DELETE', '/api/sample')).json.projects, 3);
});

test('the one fill function says when the data is already there, and its removal is the same one', () => {
  const db = openDb(':memory:');
  const first = fillSampleData(db, NOW);
  assert.deepEqual([first.added, first.projects], [true, 3]);
  const before = counts(db);
  assert.deepEqual(fillSampleData(db, NOW), { added: false, projects: 0, tasks: 0, note: words('sample_present') });
  assert.deepEqual(counts(db), before);
  assert.equal(removeSampleData(db), true);
  assert.equal(removeSampleData(db), false);
});

test('a fill that fails in its last step writes nothing', () => {
  const db = openDb(':memory:');
  seedPresets(db);
  const before = counts(db);
  db.exec("CREATE TRIGGER stop_fill BEFORE INSERT ON lessons BEGIN SELECT RAISE(ABORT, 'stop'); END");
  assert.throws(() => fillSampleData(db, NOW), /stop/);
  assert.deepEqual(counts(db), before);
});
