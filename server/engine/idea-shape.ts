// Shaping an idea: it becomes a task in triage that waits for the product manager, and the idea follows it. "Shape it"
// on Plan and a sent idea that names a project both come through here, and so does the Undo of a shaping. Call every
// function inside the transaction of the change it belongs to.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { refusal } from '../http/refusal.ts';
import { setPhase } from './apply.ts';
import { first } from './cut.ts';
import { WAITING_PM } from './waiting.ts';

const TASK_TITLE_MAX = 120;

/** The first line of an idea, short enough to be a task's title. The whole text stays in the task's description. */
export function taskTitle(text: string): string {
  const line = text.trim().split('\n')[0].trim();
  return first(line, TASK_TITLE_MAX) === line ? line : `${first(line, TASK_TITLE_MAX - 1).trimEnd()}…`;
}

/** Makes the idea's task in the project, waiting for the product manager, and marks the idea as being shaped. Returns the task's id. */
export function shapeIntoTask(db: DatabaseSync, idea: { id: string; text: string; task_ids: string }, projectId: string, now: number): string {
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(projectId) as { key: string };
  const { seq } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM tasks WHERE project_id=?').get(projectId) as { seq: number };
  const taskId = `${key}-${seq}`;
  db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, source, source_ref, stage, stage_since, created_at, updated_at) VALUES (?,?,?,?,?,'idea',?,'triage',?,?,?)")
    .run(taskId, projectId, seq, taskTitle(idea.text), idea.text, idea.id, now, now, now);
  setPhase(db, { id: taskId, project_id: projectId }, WAITING_PM, now);
  db.prepare("UPDATE ideas SET state='shaping', task_ids=? WHERE id=?").run(JSON.stringify([...(JSON.parse(idea.task_ids) as string[]), taskId]), idea.id);
  return taskId;
}

/** The first task made from the idea, as a whole row. */
export function ideaTask(db: DatabaseSync, ideaId: string): Row | null {
  const task = db.prepare("SELECT * FROM tasks WHERE source='idea' AND source_ref=? ORDER BY seq LIMIT 1").get(ideaId) as Row | undefined;
  return task ? { ...task } : null;
}

/** Takes a shaped task away again. Refused once anything depends on it or was recorded about it. */
export function removeIdeaTask(db: DatabaseSync, taskId: string): void {
  if (db.prepare('SELECT 1 FROM task_deps WHERE dep_id=? OR task_id=?').get(taskId, taskId)) throw refusal(409, 'plan_work_started');
  // Anything recorded about the task (a job, an attempt, an event) still points at it, and SQLite refuses.
  // The wait recorded when it was shaped goes with it; any other phase means work started, and the delete is refused.
  try {
    db.prepare("DELETE FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code='waiting_pm'").run(taskId);
    db.prepare('DELETE FROM tasks WHERE id=?').run(taskId);
  }
  catch { throw refusal(409, 'plan_work_started'); }
}

/** Puts a removed task back, with its wait. */
export function restoreIdeaTask(db: DatabaseSync, task: Row): void {
  const columns = Object.keys(task);
  try {
    db.prepare(`INSERT INTO tasks (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((c) => task[c] as SQLInputValue));
    setPhase(db, { id: String(task.id), project_id: String(task.project_id) }, WAITING_PM, Date.now());
  } catch { throw refusal(409, 'restore_newer_work'); }
}

// "Shape it" changes the idea and makes its task, so one line holds both.
export function readShape(db: DatabaseSync, ideaId: string): Row | null {
  const idea = db.prepare('SELECT state, task_ids FROM ideas WHERE id=?').get(ideaId) as Row | undefined;
  return idea ? { ...idea, task: ideaTask(db, ideaId) } : null;
}
export function writeShape(db: DatabaseSync, ideaId: string, row: Row): void {
  const now = readShape(db, ideaId)!.task as Row | null;
  const then = row.task as Row | null;
  if (now && !then) removeIdeaTask(db, String(now.id));
  else if (then && !now) restoreIdeaTask(db, then);
  db.prepare('UPDATE ideas SET state=?, task_ids=? WHERE id=?').run(String(row.state), String(row.task_ids), ideaId);
}
registerUndoable('idea_shape', { topic: 'plan', also: ['tasks'], read: readShape, write: (db, id, row) => writeShape(db, id, row!) });
