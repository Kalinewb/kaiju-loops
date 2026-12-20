// GET /api/feedback/choices: what the Idea and Feedback panels choose from. Projects, the tasks feedback can be about
// (newest change first, at most 50) and the last merged task, which is the one POST /api/feedback means by "the last change".
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { CHOICE_TASKS_MAX } from '../shared/feedback.ts';
import { setup } from './helpers/server.ts';

const URL = '/api/feedback/choices';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  return s;
}

function project(db: DatabaseSync, id: string, key: string, name: string) {
  db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,1)').run(id, key, name);
}
let seq = 0;
function task(db: DatabaseSync, id: string, title: string, stage: string, updatedAt: number, mergedAt: number | null = null, projectId = 'p1') {
  db.prepare(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, merged_at, created_at, updated_at)
    VALUES (?,?,?,?,?,1,'["npm test"]',?,1,?)`).run(id, projectId, ++seq, title, stage, mergedAt, updatedAt);
}

test('an empty database has no projects, no tasks and no last change', async (t) => {
  const s = await server(t);
  const r = await s.call('GET', URL);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { projects: [], tasks: [], last: null });
});

test('login is required', async (t) => {
  const s = await server(t);
  project(s.db, 'p1', 'N', 'Notch');
  const r = await s.read(await s.raw(URL));
  assert.equal(r.status, 401);
  assert.equal(JSON.stringify(r.json).includes('Notch'), false);
});

test('the projects come with their id and name only, by name', async (t) => {
  const s = await server(t);
  project(s.db, 'p2', 'K', 'kaiju Planner'); project(s.db, 'p1', 'N', 'Notch');
  const r = await s.call('GET', URL);
  assert.deepEqual(r.json.projects, [{ id: 'p2', name: 'kaiju Planner' }, { id: 'p1', name: 'Notch' }]);
});

test('only tasks that can be picked are listed, newest change first, with id and title only', async (t) => {
  const s = await server(t);
  project(s.db, 'p1', 'N', 'Notch');
  task(s.db, 'N-1', 'Ready one', 'ready', 10);
  task(s.db, 'N-2', 'Building', 'building', 50);
  task(s.db, 'N-3', 'In tests', 'tests', 30);
  task(s.db, 'N-4', 'In review', 'review', 40);
  task(s.db, 'N-5', 'Merging', 'merging', 20);
  task(s.db, 'N-6', 'Merged', 'merged', 60, 600);
  task(s.db, 'N-7', 'Triage', 'triage', 99);
  task(s.db, 'N-8', 'Held', 'held', 98);
  task(s.db, 'N-9', 'Dropped', 'dropped', 97);
  const r = await s.call('GET', URL);
  assert.deepEqual(r.json.tasks, [
    { id: 'N-6', title: 'Merged' }, { id: 'N-2', title: 'Building' }, { id: 'N-4', title: 'In review' },
    { id: 'N-3', title: 'In tests' }, { id: 'N-5', title: 'Merging' }, { id: 'N-1', title: 'Ready one' },
  ]);
});

test('at most 50 tasks, the newest ones', async (t) => {
  const s = await server(t);
  project(s.db, 'p1', 'N', 'Notch');
  assert.equal(CHOICE_TASKS_MAX, 50);
  for (let i = 1; i <= 60; i++) task(s.db, `N-${i}`, `Task ${i}`, 'ready', i);
  const { tasks } = (await s.call('GET', URL)).json;
  assert.equal(tasks.length, 50);
  assert.equal(tasks[0].id, 'N-60');
  assert.equal(tasks[49].id, 'N-11');
});

test('the last change is the most recently merged task, and null while nothing has merged', async (t) => {
  const s = await server(t);
  project(s.db, 'p1', 'N', 'Notch');
  task(s.db, 'N-1', 'Not merged', 'ready', 500);
  assert.equal((await s.call('GET', URL)).json.last, null);
  task(s.db, 'N-2', 'Older', 'merged', 1, 100);
  task(s.db, 'N-3', 'Newest', 'merged', 2, 200);
  assert.deepEqual((await s.call('GET', URL)).json.last, { id: 'N-3', title: 'Newest' });
});

test('the last change is the task that feedback about "the last change" is stored against', async (t) => {
  const s = await server(t);
  project(s.db, 'p1', 'N', 'Notch');
  task(s.db, 'N-1', 'Older', 'merged', 1, 100);
  task(s.db, 'N-2', 'Newest', 'merged', 2, 200);
  const { last } = (await s.call('GET', URL)).json;
  assert.equal((await s.call('POST', '/api/feedback', { verdict: 'bad', about: { kind: 'last' } })).status, 201);
  const [f] = s.db.prepare('SELECT task_id FROM feedback').all();
  assert.equal(f.task_id, last.id);
});

test('reading the choices records nothing', async (t) => {
  const s = await server(t);
  project(s.db, 'p1', 'N', 'Notch');
  await s.call('GET', URL);
  assert.equal((s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n, 0);
});
