// A sent idea that names a project goes to its product manager at once; one with no project waits to be shaped. One Undo
// takes back the idea and its task together.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const all = (db: DatabaseSync, table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((r) => ({ ...r }));

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  s.db.prepare("INSERT INTO loops (project_id, state) VALUES ('p1','running')").run();
  const send = async (body: object) => {
    const r = await s.call('POST', '/api/ideas', body);
    assert.equal(r.status, 201);
    return { id: r.json.id as string, note: r.json.note, changeId: r.headers.get('x-change-id')! };
  };
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const rows = () => ({ ideas: all(s.db, 'ideas'), tasks: all(s.db, 'tasks') });
  const openPhases = () => s.db.prepare('SELECT phase, cause_code, cause_tech, cause_plain FROM phases WHERE ended_at IS NULL').all().map((r) => ({ ...r }));
  return { ...s, send, undo, rows, openPhases };
}

test('an idea with a project gives one task that waits for the product manager, with a cause in both wordings', async (t) => {
  const s = await server(t);
  const sent = await s.send({ text: 'Export as CSV\nWith headers', project: 'N' });
  const { ideas, tasks } = s.rows();
  assert.deepEqual(ideas.map((i) => [i.state, i.task_ids]), [['shaping', '["N-1"]']]);
  assert.deepEqual(tasks.map((x) => [x.id, x.title, x.body, x.stage, x.source, x.source_ref]), [['N-1', 'Export as CSV', 'Export as CSV\nWith headers', 'triage', 'idea', sent.id]]);
  const phases = s.openPhases();
  assert.deepEqual(phases.map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_pm']]);
  assert.ok(phases[0].cause_tech && phases[0].cause_plain);
  const note = words('idea_saved_shaping', { id: sent.id, taskId: 'N-1' });
  assert.deepEqual(sent.note, note);
  assert.equal(note.plain, 'Saved. The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.');
  assert.equal(all(s.db, 'changes').length, 1);
});

test('an idea with no project gives no task, even when there is only one project, and says what to do', async (t) => {
  const s = await server(t);
  const sent = await s.send({ text: 'Dark mode' });
  assert.deepEqual(s.rows().ideas.map((i) => [i.project_id, i.state]), [[null, 'new']]);
  assert.equal(s.rows().tasks.length, 0);
  assert.deepEqual(sent.note, words('idea_saved_no_project', { id: sent.id }));
  assert.equal(sent.note.plain, 'Saved. It has no project yet: choose one on Plan, under Ideas, and press "Shape it".');
  assert.ok(sent.note.tech);
});

test('one Undo removes the idea, its task and the wait, and undoing that brings them back', async (t) => {
  const s = await server(t);
  const sent = await s.send({ text: 'Export', project: 'N' });
  const before = s.rows();
  const undone = await s.undo(sent.changeId);
  assert.equal(undone.status, 200);
  assert.deepEqual(s.rows(), { ideas: [], tasks: [] });
  assert.deepEqual(s.openPhases(), []);
  const redone = await s.undo(undone.json.changeId);
  assert.equal(redone.status, 200);
  assert.deepEqual(s.rows(), before);
  assert.deepEqual(s.openPhases().map((p) => p.cause_code), ['waiting_pm']);
  assert.equal((await s.undo(redone.json.changeId)).status, 200);
  assert.deepEqual(s.rows(), { ideas: [], tasks: [] });
});

for (const [what, change] of [['the task', "UPDATE tasks SET title='Renamed'"], ['the idea', "UPDATE ideas SET state='shaped'"]] as const) {
  test(`Undo is refused once ${what} has changed, and nothing is lost`, async (t) => {
    const s = await server(t);
    const sent = await s.send({ text: 'Export', project: 'N' });
    s.db.prepare(change).run();
    const before = s.rows();
    assert.equal((await s.undo(sent.changeId)).status, 409);
    assert.deepEqual(s.rows(), before);
    assert.equal(s.openPhases().length, 1);
  });
}

test('a line written before, holding only the idea, still undoes and redoes', async (t) => {
  const s = await server(t);
  const sent = await s.send({ text: 'Old one' });
  const [line] = all(s.db, 'changes');
  assert.ok(!('task' in JSON.parse(line.after as string)), 'the bare row, as earlier versions wrote it');
  const before = s.rows();
  const undone = await s.undo(sent.changeId);
  assert.equal(undone.status, 200);
  assert.equal(s.rows().ideas.length, 0);
  assert.equal((await s.undo(undone.json.changeId)).status, 200);
  assert.deepEqual(s.rows(), before);
});

for (const table of ['tasks', 'phases', 'changes']) {
  test(`a failure while writing to ${table} stores neither the idea nor the task`, async (t) => {
    const s = await server(t);
    s.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    const r = await s.call('POST', '/api/ideas', { text: 'Export', project: 'N' });
    assert.equal(r.status, 500);
    assert.deepEqual(s.rows(), { ideas: [], tasks: [] });
    assert.deepEqual(s.openPhases(), []);
  });
}
