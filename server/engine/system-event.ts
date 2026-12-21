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

export interface InsertEvent {
  at: number;
  projectId: string;
  taskId: string | null;
  actorKind: 'runner' | 'system' | 'owner' | 'person';
  actorId: string | null;
  kind: string;
  text: { code: string; tech: string; plain: string };
  plainBy: string;
  data: object;
}

/** The only statement that writes a row of `events`; it makes the id itself. */
export function insertEvent(db: DatabaseSync, e: InsertEvent): void {
  db.prepare('INSERT INTO events (id, at, project_id, task_id, actor_kind, actor_id, kind, text_code, text_tech, text_plain, text_plain_by, data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(), e.at, e.projectId, e.taskId, e.actorKind, e.actorId, e.kind, e.text.code, e.text.tech, e.text.plain, e.plainBy, JSON.stringify(e.data));
}

export function systemEvent(db: DatabaseSync, e: SystemEvent): void {
  insertEvent(db, { at: e.at, projectId: e.projectId, taskId: e.taskId, actorKind: 'system', actorId: null, kind: e.kind, text: e.text, plainBy: 'template', data: e.data });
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
