import type { DatabaseSync } from 'node:sqlite';
import type { Row } from '../changes.ts';

// "Move to the top" records only the pin, so one Undo takes back the move and never a newer change to the task. The
// one Undo for the 'tasks' table (server/engine/task-undo.ts) serves this shape and the full-row ones.
export const readPin = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare('SELECT queue_pin FROM tasks WHERE id=?').get(id) as Row | undefined;
  return row ? { ...row } : null;
};
export const writePin = (db: DatabaseSync, id: string, row: Row): void => {
  db.prepare('UPDATE tasks SET queue_pin=?, updated_at=? WHERE id=?').run(Number(row.queue_pin), Date.now(), id);
};
