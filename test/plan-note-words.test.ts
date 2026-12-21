// The Plan routes word every note from shared/words.ts: the same code, the same two wordings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAN_NOTE_CODES, words } from '../shared/words.ts';
import { addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

test('PLAN_NOTE_CODES holds exactly twelve codes, each with both wordings and no id, pin or command in the plain one', () => {
  assert.equal(PLAN_NOTE_CODES.length, 12);
  assert.equal(new Set(PLAN_NOTE_CODES).size, 12);
  for (const code of PLAN_NOTE_CODES) {
    const w = words(code, { id: '3f2a9c1e-1111-4222-8333-444455556666', taskId: 'N-9', dir: 'up', end: 'first', pin: 4, place: 2 });
    assert.equal(w.code, code);
    assert.ok(w.tech.trim().length > 0, `${code} tech`);
    assert.ok(w.plain.trim().length > 0, `${code} plain`);
    assert.doesNotMatch(w.plain, /[0-9a-f]{8}-[0-9a-f]{4}-|queue_pin|\bpin\b|`/i, `${code} plain`);
  }
});

test('the Plan routes answer with the words from words(), and the plain sentences are today\'s', async (t) => {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  await s.login();
  const same = (note: any, code: string, params: Record<string, string | number>, plain: string) => {
    assert.deepEqual(note, words(code, params));
    assert.equal(note.plain, plain);
  };

  const a = await s.call('POST', '/api/goals', { title: 'First goal' });
  same(a.json.note, 'goal_added', { id: a.json.id }, 'Goal added.');
  const b = await s.call('POST', '/api/goals', { title: 'Second goal' });
  const same1 = await s.call('PATCH', `/api/goals/${a.json.id}`, { title: 'First goal' });
  same(same1.json.note, 'goal_same_name', { id: a.json.id }, 'The goal already has that name.');
  const renamed = await s.call('PATCH', `/api/goals/${a.json.id}`, { title: 'Renamed goal' });
  same(renamed.json.note, 'goal_renamed', { id: a.json.id }, 'Goal renamed.');
  const top = await s.call('POST', `/api/goals/${a.json.id}/move`, { dir: 'up' });
  same(top.json.note, 'goal_at_end', { id: a.json.id, end: 'first' }, 'This goal is already first.');
  const bottom = await s.call('POST', `/api/goals/${b.json.id}/move`, { dir: 'down' });
  same(bottom.json.note, 'goal_at_end', { id: b.json.id, end: 'last' }, 'This goal is already last.');
  const moved = await s.call('POST', `/api/goals/${b.json.id}/move`, { dir: 'up' });
  same(moved.json.note, 'goal_moved', { id: b.json.id, dir: 'up' }, 'Goal moved up.');

  addTask(s.db, 'N-2', 2, { priority: 'high' });
  const first = await s.call('POST', '/api/tasks/N-2/top');
  same(first.json.note, 'task_top', { id: 'N-2', pin: 1 }, 'It is now first in the queue.');
  const again = await s.call('POST', '/api/tasks/N-2/top');
  same(again.json.note, 'task_already_top', { id: 'N-2' }, 'You already moved this one ahead. Repairs, Critical tasks, your goals and priority still come first.');
  const behind = await s.call('POST', '/api/tasks/N-1/top');
  same(behind.json.note, 'task_top_of_group', { id: 'N-1', pin: 2, place: 2 }, 'It is now number 2 in the queue. Repairs, Critical tasks, your goals and priority still come first.');

  s.db.prepare('INSERT INTO ideas (id, project_id, text, created_at) VALUES (?,?,?,?)').run('i1', 'p1', 'An idea', '2026-01-01 00:00:00');
  s.db.prepare('INSERT INTO ideas (id, project_id, text, created_at) VALUES (?,?,?,?)').run('i2', 'p1', 'Another idea', '2026-01-01 00:00:00');
  const shaped = await s.call('POST', '/api/ideas/i1/shape');
  assert.equal(shaped.status, 200);
  const taskId = (s.db.prepare("SELECT id FROM tasks WHERE source_ref='i1'").get() as { id: string }).id;
  same(shaped.json.note, 'idea_shaping', { id: 'i1', taskId }, 'The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.');
  const dropped = await s.call('POST', '/api/ideas/i2/drop');
  same(dropped.json.note, 'idea_dropped', { id: 'i2' }, 'Idea dropped.');
});
