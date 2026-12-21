/** The one place a project's own events are written: the engine speaking, with a template wording. */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../../shared/api.ts';

export interface SystemEvent {
  at: number;
  projectId: string;
  taskId: string | null;
  kind: string;
  /** A `words()` result: the code with both wordings. */
  text: Words & { code: string };
  data: object;
}

export function systemEvent(db: DatabaseSync, e: SystemEvent): void {
  db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by, data) VALUES (?,?,?,?,'system',?,?,?,?,'template',?)")
    .run(randomUUID(), e.at, e.projectId, e.taskId, e.kind, e.text.code, e.text.tech, e.text.plain, JSON.stringify(e.data));
}

/**
 * Writes a project-level event (no task) once per red commit: nothing is written when the project already has one with
 * the same text code and the same `data.red`. Returns whether a row was written.
 */
export function systemEventOnce(db: DatabaseSync, e: Omit<SystemEvent, 'taskId'> & { oncePerRed: string }): boolean {
  const { oncePerRed, ...rest } = e;
  if (db.prepare("SELECT 1 FROM events WHERE project_id=? AND task_id IS NULL AND text_code=? AND json_extract(data, '$.red') = ?").get(e.projectId, e.text.code, oncePerRed)) return false;
  systemEvent(db, { ...rest, taskId: null, data: { ...e.data, red: oncePerRed } });
  return true;
}
