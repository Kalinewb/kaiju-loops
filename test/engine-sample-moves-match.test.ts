// Sample data: what a Team moves line says is what the sample task it is about shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.ts';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects, removeSampleData } from '../server/engine/sample-projects.ts';
import { addSampleTalk } from '../server/engine/sample-talk.ts';
import { all, one } from './helpers/engine.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();

interface Event { task_id: string; at: number; text_plain: string }

function filled(): DatabaseSync {
  const db = openDb(':memory:');
  addSampleProjects(db, NOW);
  addSampleBoard(db, NOW);
  addSampleTalk(db, NOW);
  return db;
}

const stageOf = (db: DatabaseSync, id: string) => one<{ stage: string }>(db, 'SELECT stage FROM tasks WHERE id=?', id).stage;

test('the split line names the parts the dropped task was split into', () => {
  const db = filled();
  const e = one<Event>(db, "SELECT * FROM events WHERE kind='split'");
  assert.equal(stageOf(db, e.task_id), 'dropped');
  const parts = all<{ title: string; stage: string; source_ref: string }>(db, 'SELECT title, stage, source_ref FROM tasks WHERE parent_id=?', e.task_id);
  assert.equal(parts.length, 2);
  assert.match(e.text_plain, /into 2 smaller tasks/);
  for (const part of parts) {
    assert.equal(part.stage, 'ready');
    assert.equal(part.source_ref, e.task_id);
    assert.ok(e.text_plain.includes(part.title), part.title);
  }
});

test('the line about a stronger model is on a task that failed twice before its open attempt', () => {
  const db = filled();
  const events = all<Event & { kind: string }>(db, "SELECT * FROM events WHERE text_code='assign_escalated'");
  assert.deepEqual(events.map((e) => e.kind), ['escalated']);
  const [e] = events;
  const attempts = all<{ outcome: string | null; counted: number; ended_at: number | null; tier: string }>(db, 'SELECT * FROM attempts WHERE task_id=? ORDER BY n', e.task_id);
  const failed = attempts.filter((a) => a.outcome === 'checks_failed' && a.counted === 1 && a.ended_at !== null && a.ended_at < e.at);
  assert.equal(failed.length, 2);
  assert.deepEqual(attempts.filter((a) => a.ended_at === null).map((a) => a.tier), ['strong']);
});

test('a line saying you started a task again is on a task you had stopped, which now waits', () => {
  const db = filled();
  const events = all<Event>(db, "SELECT * FROM events WHERE text_code='task_started'");
  assert.ok(events.length >= 1);
  for (const e of events) {
    assert.ok(all(db, "SELECT 1 FROM events WHERE task_id=? AND text_code='task_stopped' AND at<?", e.task_id, e.at).length > 0);
    assert.equal(stageOf(db, e.task_id), 'ready');
    assert.equal(all(db, "SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND phase LIKE 'waiting_%'", e.task_id).length, 1);
  }
});

test('removing the sample data leaves no task and no event of the sample projects', () => {
  const db = filled();
  assert.equal(removeSampleData(db), true);
  for (const table of ['tasks', 'events']) assert.equal(all(db, `SELECT 1 FROM ${table} WHERE project_id LIKE 'sample-%'`).length, 0, table);
});
