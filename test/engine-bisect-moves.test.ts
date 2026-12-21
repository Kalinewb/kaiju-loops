// The input of a bisect: the moves of a project's main line between its last green commit and its red one.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { bisectMoves } from '../server/engine/bisect-moves.ts';
import type { MergedTask } from '../runner/bisect.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  return s;
}
/** Task `N-<seq>` merged at minute `at` as commit `sha`. */
function merge(db: DatabaseSync, seq: number, sha: string, at: number, o: { stage?: string; project?: string } = {}) {
  const id = `N-${seq}`;
  addTask(db, id, seq, { stage: o.stage ?? 'merged' });
  db.prepare('UPDATE tasks SET merged_at=?, merged_sha=?, project_id=? WHERE id=?').run(T0 + at * 60000, sha, o.project ?? 'p1', id);
  return id;
}

test('three single-task moves after green are chained from green to red', (t) => {
  const s = world(); t.after(s.close);
  merge(s.db, 2, 'g', 1); merge(s.db, 3, 'a', 2); merge(s.db, 4, 'b', 3); merge(s.db, 5, 'r', 4);
  assert.deepEqual(bisectMoves(s.db, 'p1', 'g', 'r'), [
    { taskId: 'N-3', from: 'g', sha: 'a' },
    { taskId: 'N-4', from: 'a', sha: 'b' },
    { taskId: 'N-5', from: 'b', sha: 'r' },
  ]);
});

test('tasks that landed in one move repeat the same from and sha', (t) => {
  const s = world(); t.after(s.close);
  merge(s.db, 2, 'g', 1); merge(s.db, 3, 'a', 2); merge(s.db, 4, 'a', 2); merge(s.db, 5, 'r', 3);
  assert.deepEqual(bisectMoves(s.db, 'p1', 'g', 'r'), [
    { taskId: 'N-3', from: 'g', sha: 'a' },
    { taskId: 'N-4', from: 'g', sha: 'a' },
    { taskId: 'N-5', from: 'a', sha: 'r' },
  ]);
});

test('a green or red commit no task merged gives null', (t) => {
  const s = world(); t.after(s.close);
  merge(s.db, 2, 'g', 1); merge(s.db, 3, 'r', 2);
  assert.equal(bisectMoves(s.db, 'p1', 'nope', 'r'), null);
  assert.equal(bisectMoves(s.db, 'p1', 'g', 'nope'), null);
  assert.equal(bisectMoves(s.db, 'p1', 'nope', 'nope2'), null);
});

test('red at or before green gives null', (t) => {
  const s = world(); t.after(s.close);
  merge(s.db, 2, 'g', 1); merge(s.db, 3, 'r', 2);
  assert.equal(bisectMoves(s.db, 'p1', 'r', 'g'), null);
  assert.equal(bisectMoves(s.db, 'p1', 'g', 'g'), null);
});

test('tasks of another project and tasks not merged never appear', (t) => {
  const s = world(); t.after(s.close);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','M','Other',?)").run(T0);
  merge(s.db, 2, 'g', 1);
  merge(s.db, 3, 'x', 2, { project: 'p2' });
  merge(s.db, 4, 'y', 3, { stage: 'ready' });
  merge(s.db, 5, 'r', 4);
  assert.deepEqual(bisectMoves(s.db, 'p1', 'g', 'r'), [{ taskId: 'N-5', from: 'g', sha: 'r' }]);
  assert.equal(bisectMoves(s.db, 'p1', 'g', 'x'), null);
  assert.equal(bisectMoves(s.db, 'p1', 'g', 'y'), null);
});

test('the result is accepted as the runner\'s merged list', (t) => {
  const s = world(); t.after(s.close);
  merge(s.db, 2, 'g', 1); merge(s.db, 3, 'a', 2); merge(s.db, 4, 'r', 3);
  const moves = bisectMoves(s.db, 'p1', 'g', 'r');
  assert.ok(moves);
  const merged: MergedTask[] = moves;
  assert.equal(merged.length, 2);
});
