import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { registerUndoable } from '../server/changes.ts';
import {
  IDEA_MAX, IDEA_TOO_LONG, NAME_MAX, NAME_TOO_LONG, NOTE_MAX, NOTE_NOT_TEXT, NOTE_TOO_LONG, NO_ABOUT, NO_IDEA, NO_PICK, NO_PROJECT, NO_TASK, NO_TASK_PICKED,
  NO_VERDICT,
} from '../server/routes/feedback.ts';
import { setup } from './helpers/server.ts';

const GOOD = 'Saved as a lesson: the team keeps doing this.';
const BAD = 'Saved. The product manager turns it into a task or a rule, and tells you which.';

const all = (db: DatabaseSync, table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((r) => ({ ...r }));
const stored = (db: DatabaseSync) => ['ideas', 'feedback', 'lessons', 'changes'].map((t) => all(db, t).length);

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  return { ...s, seen };
}

function project(db: DatabaseSync) {
  db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  db.prepare("INSERT INTO loops (project_id, state) VALUES ('p1','running')").run();
}
function task(db: DatabaseSync, id: string, title: string, mergedAt: number | null = null) {
  const seq = all(db, 'tasks').length + 1;
  db.prepare(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, merged_at, created_at, updated_at)
    VALUES (?,'p1',?,?,?,1,'["npm test"]',?,1,1)`).run(id, seq, title, mergedAt === null ? 'ready' : 'merged', mergedAt);
}

test('an idea for a project named by key or id is being shaped, and one for none is saved as new', async (t) => {
  const s = await server(t);
  project(s.db);
  const r = await s.call('POST', '/api/ideas', { text: '  Export as CSV \n', project: 'N' });
  assert.equal(r.status, 201);
  assert.ok(r.headers.get('x-change-id'));
  assert.equal((await s.call('POST', '/api/ideas', { text: 'By id', project: 'p1' })).status, 201);
  assert.equal((await s.call('POST', '/api/ideas', { text: 'x'.repeat(IDEA_MAX) })).status, 201);
  const rows = all(s.db, 'ideas');
  assert.deepEqual(rows.map((i) => [i.project_id, i.state]), [['p1', 'shaping'], ['p1', 'shaping'], [null, 'new']]);
  assert.equal(rows[0].id, r.json.id);
  assert.equal(rows[0].text, 'Export as CSV');
  assert.deepEqual(s.seen, [{ topic: 'plan', project: 'N' }, { topic: 'tasks', project: 'N' }, { topic: 'plan', project: 'N' }, { topic: 'tasks', project: 'N' }, { topic: 'plan' }]);
  assert.equal(all(s.db, 'changes').length, 3);
});

test('good feedback on the last change makes one active lesson about the most recently merged task', async (t) => {
  const s = await server(t);
  project(s.db);
  task(s.db, 't-old', 'Older', 100); task(s.db, 't-new', 'Newest', 200); task(s.db, 't-open', 'Not merged');
  const r = await s.call('POST', '/api/feedback', { verdict: 'good', about: { kind: 'last' } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json, { id: r.json.id, text: GOOD });
  const [f] = all(s.db, 'feedback');
  const lessons = all(s.db, 'lessons');
  assert.equal(lessons.length, 1);
  assert.deepEqual([f.polarity, f.about, f.task_id, f.screen_ref, f.text, f.outcome, f.outcome_ref], ['good', 'last_change', 't-new', null, '', 'lesson', lessons[0].id]);
  assert.deepEqual([lessons[0].project_id, lessons[0].source, lessons[0].source_ref, lessons[0].active, lessons[0].text],
    ['p1', 'feedback', f.id, 1, 'Keep doing what was done in "Newest".']);
  assert.ok(r.headers.get('x-change-id'));
  assert.deepEqual(s.seen, [{ topic: 'events', project: 'N' }]);
});

test('the last change with nothing merged has no task, and a note is the lesson', async (t) => {
  const s = await server(t);
  await s.call('POST', '/api/feedback', { verdict: 'good', about: { kind: 'last' } });
  await s.call('POST', '/api/feedback', { verdict: 'good', about: { kind: 'last' }, note: '  Small changes  ' });
  assert.deepEqual(all(s.db, 'feedback').map((f) => [f.about, f.task_id]), [['last_change', null], ['last_change', null]]);
  assert.deepEqual(all(s.db, 'lessons').map((l) => [l.project_id, l.text]), [[null, 'Keep doing what the last change did.'], [null, 'Small changes']]);
});

test('bad feedback on a task becomes a task to shape, one on the screen an idea, and neither a lesson', async (t) => {
  const s = await server(t);
  project(s.db);
  task(s.db, 't1', 'A card');
  const r = await s.call('POST', '/api/feedback', { verdict: 'bad', about: { kind: 'task', id: 't1' }, note: 'Too slow' });
  assert.deepEqual(r.json, { id: r.json.id, text: BAD });
  assert.equal((await s.call('POST', '/api/feedback', { verdict: 'bad', about: { kind: 'screen', name: ' the Merged today column ' } })).status, 201);
  const rows = all(s.db, 'feedback');
  const made = all(s.db, 'tasks')[1], screenIdea = all(s.db, 'ideas')[1];
  assert.deepEqual(rows.map((f) => [f.polarity, f.about, f.task_id, f.text, f.outcome, f.outcome_ref]),
    [['bad', 'task', 't1', 'Too slow', 'task', made.id], ['bad', 'screen', null, '', null, screenIdea.id]]);
  assert.deepEqual(JSON.parse(rows[1].screen_ref as string), { label: 'the Merged today column' });
  assert.equal(all(s.db, 'lessons').length, 0);
});

test('good feedback on the screen says what was praised', async (t) => {
  const s = await server(t);
  await s.call('POST', '/api/feedback', { verdict: 'good', about: { kind: 'screen', name: 'the figures' } });
  assert.equal(all(s.db, 'lessons')[0].text, 'Keep this as it is on the screen: the figures.');
});

test('what cannot be saved is refused in plain words and stores nothing', async (t) => {
  const s = await server(t);
  const screen = { kind: 'screen', name: 'the figures' };
  const cases: [string, unknown, number, string][] = [
    ['/api/ideas', {}, 400, NO_IDEA],
    ['/api/ideas', { text: '   ' }, 400, NO_IDEA],
    ['/api/ideas', { text: 7 }, 400, NO_IDEA],
    ['/api/ideas', { text: 'x'.repeat(IDEA_MAX + 1) }, 400, IDEA_TOO_LONG],
    ['/api/ideas', { text: 'ok', project: 'nope' }, 400, NO_PROJECT],
    ['/api/ideas', { text: 'ok', project: 7 }, 400, NO_PROJECT],
    ['/api/feedback', { about: screen }, 400, NO_VERDICT],
    ['/api/feedback', { verdict: 'fine', about: screen }, 400, NO_VERDICT],
    ['/api/feedback', { verdict: 'good' }, 400, NO_ABOUT],
    ['/api/feedback', { verdict: 'good', about: { kind: 'mood' } }, 400, NO_ABOUT],
    ['/api/feedback', { verdict: 'good', about: { kind: 'task' } }, 400, NO_TASK_PICKED],
    ['/api/feedback', { verdict: 'good', about: { kind: 'task', id: 'gone' } }, 400, NO_TASK],
    ['/api/feedback', { verdict: 'good', about: { kind: 'screen', name: ' ' } }, 400, NO_PICK],
    ['/api/feedback', { verdict: 'good', about: { kind: 'screen', name: 'x'.repeat(NAME_MAX + 1) } }, 400, NAME_TOO_LONG],
    ['/api/feedback', { verdict: 'good', about: screen, note: 7 }, 400, NOTE_NOT_TEXT],
    ['/api/feedback', { verdict: 'good', about: screen, note: 'x'.repeat(NOTE_MAX + 1) }, 400, NOTE_TOO_LONG],
  ];
  for (const [path, body, status, error] of cases) {
    const r = await s.call('POST', path, body);
    assert.deepEqual([r.status, r.json.error], [status, error], `${path} ${JSON.stringify(body).slice(0, 80)}`);
    assert.equal(r.headers.get('x-change-id'), null);
  }
  assert.deepEqual(stored(s.db), [0, 0, 0, 0]);
  assert.deepEqual(s.seen, []);
});

test('Undo takes an idea back, and undoing that brings it back', async (t) => {
  const s = await server(t);
  // Whoever else changes ideas registers the table's name; that must not replace how a sent idea is undone.
  registerUndoable('ideas', { read: () => null, write: () => assert.fail('not the sent idea\'s own Undo') });
  const sent = await s.call('POST', '/api/ideas', { text: 'Dark mode' });
  const before = all(s.db, 'ideas');
  s.seen.length = 0;
  const undone = await s.call('POST', `/api/undo/${sent.headers.get('x-change-id')}`);
  assert.equal(undone.status, 200);
  assert.equal(all(s.db, 'ideas').length, 0);
  assert.deepEqual(s.seen, [{ topic: 'plan' }, { topic: 'tasks' }]);
  assert.equal((await s.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);
  assert.deepEqual(all(s.db, 'ideas'), before);
});

test('an idea that was taken up since is not undone', async (t) => {
  const s = await server(t);
  const sent = await s.call('POST', '/api/ideas', { text: 'Dark mode' });
  s.db.prepare("UPDATE ideas SET state='shaping'").run();
  assert.equal((await s.call('POST', `/api/undo/${sent.headers.get('x-change-id')}`)).status, 409);
  assert.equal(all(s.db, 'ideas').length, 1);
});

test('Undo of good feedback removes the feedback and its lesson together, even after the lesson was used', async (t) => {
  const s = await server(t);
  await s.call('POST', '/api/feedback', { verdict: 'good', about: { kind: 'screen', name: 'an earlier one' } });
  const sent = await s.call('POST', '/api/feedback', { verdict: 'good', about: { kind: 'screen', name: 'the figures' } });
  const before = [all(s.db, 'feedback'), all(s.db, 'lessons')];
  s.db.prepare('UPDATE lessons SET used=3 WHERE source_ref=?').run(sent.json.id);
  s.seen.length = 0;
  const undone = await s.call('POST', `/api/undo/${sent.headers.get('x-change-id')}`);
  assert.equal(undone.status, 200);
  assert.deepEqual([all(s.db, 'feedback'), all(s.db, 'lessons')], [before[0].slice(0, 1), before[1].slice(0, 1)]);
  assert.deepEqual(s.seen, [{ topic: 'events' }]);
  assert.equal((await s.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);
  assert.deepEqual([all(s.db, 'feedback'), all(s.db, 'lessons')], before);
});

test('a token that may only look cannot send an idea or feedback', async (t) => {
  const s = await server(t);
  const token = await s.makeToken('read');
  for (const [path, body] of [['/api/ideas', { text: 'x' }], ['/api/feedback', { verdict: 'good', about: { kind: 'last' } }]] as const) {
    assert.equal((await s.withToken(token, 'POST', path, body)).status, 403);
  }
  assert.deepEqual(stored(s.db), [0, 0, 0, 0]);
});
