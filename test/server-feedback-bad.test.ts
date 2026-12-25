// Bad feedback reaches the product manager: about a task it is shaped into a new task, with no task to name a project it
// waits on Plan as an idea. One Undo takes all of it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { addSampleProjects, removeSampleData } from '../server/engine/sample-projects.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const SHAPED = words('feedback_saved_bad').plain;
const ON_PLAN = 'Saved as an idea on Plan. Choose a project for it there and press "Shape it".';

const all = (db: DatabaseSync, table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((r) => ({ ...r }));
const counts = (db: DatabaseSync) => ['ideas', 'tasks', 'feedback', 'lessons', 'changes'].map((t) => all(db, t).length);
const rows = (db: DatabaseSync) => ['ideas', 'tasks', 'feedback'].map((t) => all(db, t));

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  const bad = (about: unknown, note?: string) => s.call('POST', '/api/feedback', { verdict: 'bad', about, note });
  return { ...s, seen, bad };
}

/** A project with two merged tasks and one that is not merged. */
function project(db: DatabaseSync) {
  db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  db.prepare("INSERT INTO loops (project_id, state) VALUES ('p1','running')").run();
  const task = db.prepare(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, merged_at, checks, created_at, updated_at)
    VALUES (?,'p1',?,?,?,1,?,'["npm test"]',1,1)`);
  task.run('N-1', 1, 'Older change', 'merged', 100);
  task.run('N-2', 2, 'Newest change', 'merged', 200);
  task.run('N-3', 3, 'A card', 'ready', null);
}

/** The newest idea and the task made from it, checked to be a pair that waits for the product manager. */
function shaped(db: DatabaseSync) {
  const idea = all(db, 'ideas').at(-1)!, task = all(db, 'tasks').at(-1)!;
  assert.deepEqual([idea.project_id, idea.state, idea.task_ids], ['p1', 'shaping', JSON.stringify([task.id])]);
  assert.deepEqual([task.project_id, task.stage, task.source, task.source_ref, task.body], ['p1', 'triage', 'idea', idea.id, idea.text]);
  assert.deepEqual(db.prepare('SELECT cause_code FROM phases WHERE task_id=? AND ended_at IS NULL').all(String(task.id)).map((p) => p.cause_code), ['waiting_pm']);
  return { idea, task };
}

test('feedback on a task makes one idea being shaped and one task that waits for the product manager', async (t) => {
  const s = await server(t);
  project(s.db);
  const r = await s.bad({ kind: 'task', id: 'N-3' }, '  Too slow  ');
  assert.equal(r.status, 201);
  assert.deepEqual(r.json, { id: r.json.id, text: SHAPED });
  assert.ok(r.headers.get('x-change-id'));
  assert.deepEqual(counts(s.db), [1, 4, 1, 0, 1]);
  const first = shaped(s.db);
  assert.equal(first.idea.text, 'Too slow\n\nThe owner sent this as bad feedback about "A card".');
  assert.equal(first.task.title, 'Too slow');
  const [f] = all(s.db, 'feedback');
  assert.deepEqual([f.task_id, f.outcome, f.outcome_ref], ['N-3', 'task', first.task.id]);
  assert.deepEqual(s.seen, [{ topic: 'events', project: 'N' }, { topic: 'plan', project: 'N' }, { topic: 'tasks', project: 'N' }]);

  await s.bad({ kind: 'task', id: 'N-3' });
  assert.deepEqual(counts(s.db), [2, 5, 2, 0, 2]);
  const second = shaped(s.db);
  assert.equal(second.idea.text, 'Make "A card" better\n\nThe owner marked it as bad and gave no reason.');
  for (const { idea } of [first, second]) assert.doesNotMatch(String(idea.text), /N-\d/);
});

test('feedback on the last change is shaped for the most recently merged task', async (t) => {
  const s = await server(t);
  project(s.db);
  const r = await s.bad({ kind: 'last' });
  assert.deepEqual(r.json, { id: r.json.id, text: SHAPED });
  const made = shaped(s.db);
  assert.equal(made.idea.text, 'Make "Newest change" better\n\nThe owner marked it as bad and gave no reason.');
  const [f] = all(s.db, 'feedback');
  assert.deepEqual([f.about, f.task_id, f.outcome, f.outcome_ref], ['last_change', 'N-2', 'task', made.task.id]);
});

test('the screen, and the last change with nothing merged, make a new idea with no project', async (t) => {
  const s = await server(t);
  const screen = await s.bad({ kind: 'screen', name: 'the figures' }, 'Hard to read');
  const last = await s.bad({ kind: 'last' });
  for (const r of [screen, last]) assert.deepEqual([r.status, r.json], [201, { id: r.json.id, text: ON_PLAN }]);
  const ideas = all(s.db, 'ideas');
  assert.deepEqual(ideas.map((i) => [i.project_id, i.state, i.text]), [
    [null, 'new', 'Hard to read\n\nThe owner sent this as bad feedback about "the figures".'],
    [null, 'new', 'Make "the last change" better\n\nThe owner marked it as bad and gave no reason.'],
  ]);
  assert.equal(all(s.db, 'tasks').length, 0);
  assert.deepEqual(all(s.db, 'feedback').map((f) => [f.outcome, f.outcome_ref]), [[null, ideas[0].id], [null, ideas[1].id]]);
  assert.deepEqual(s.seen, [{ topic: 'events' }, { topic: 'plan' }, { topic: 'events' }, { topic: 'plan' }]);
});

test('Undo takes all of it away, and undoing that brings it back as it was', async (t) => {
  const s = await server(t);
  project(s.db);
  for (const about of [{ kind: 'task', id: 'N-3' }, { kind: 'screen', name: 'the figures' }]) {
    const before = rows(s.db);
    const sent = await s.bad(about, 'Wrong');
    const after = rows(s.db);
    s.seen.length = 0;
    const undone = await s.call('POST', `/api/undo/${sent.headers.get('x-change-id')}`);
    assert.equal(undone.status, 200);
    assert.deepEqual(rows(s.db), before);
    assert.deepEqual(s.seen, [{ topic: 'plan' }, { topic: 'tasks' }, { topic: 'events' }]);
    assert.equal((await s.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);
    assert.deepEqual(rows(s.db), after);
  }
});

test('Undo is refused, and every row stays, once the task or the idea has moved on', async (t) => {
  const s = await server(t);
  project(s.db);
  const cases: [unknown, string][] = [
    [{ kind: 'task', id: 'N-3' }, `UPDATE tasks SET stage='ready', checks='["npm test"]' WHERE stage='triage'`],
    [{ kind: 'task', id: 'N-3' }, "UPDATE ideas SET state='shaped' WHERE state='shaping'"],
    [{ kind: 'screen', name: 'the figures' }, "UPDATE ideas SET state='shaping' WHERE state='new'"],
    // The task still looks the same, but work on it has been queued.
    [{ kind: 'task', id: 'N-3' }, `INSERT INTO jobs (id, kind, task_id, project_id, created_at)
      SELECT 'j1', 'role', id, project_id, 1 FROM tasks ORDER BY rowid DESC LIMIT 1`],
  ];
  for (const [about, moved] of cases) {
    const sent = await s.bad(about);
    s.db.prepare(moved).run();
    const before = [rows(s.db), counts(s.db)];
    assert.equal((await s.call('POST', `/api/undo/${sent.headers.get('x-change-id')}`)).status, 409, moved);
    assert.deepEqual([rows(s.db), counts(s.db)], before, moved);
  }
});

test('a refused request makes no idea and no task', async (t) => {
  const s = await server(t);
  project(s.db);
  const before = counts(s.db);
  for (const r of [await s.bad({ kind: 'task', id: 'gone' }), await s.bad({ kind: 'screen', name: ' ' }), await s.bad({ kind: 'last' }, 'x'.repeat(1001))]) {
    assert.equal(r.status, 400);
  }
  assert.deepEqual(counts(s.db), before);
  assert.deepEqual(s.seen, []);
});

test('removing the sample data takes away what feedback on a sample task made', async (t) => {
  const s = await server(t);
  addSampleProjects(s.db, Date.now());
  s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at)
    VALUES ('made-up','sample-northwind-shop',1,'A card','ready',1,'["npm test"]',1,1)`).run();
  assert.equal((await s.bad({ kind: 'task', id: 'made-up' }, 'Wrong')).status, 201);
  assert.deepEqual(counts(s.db), [1, 2, 1, 0, 1]);
  assert.equal(removeSampleData(s.db), true);
  assert.deepEqual(counts(s.db), [0, 0, 0, 0, 0]);
});
