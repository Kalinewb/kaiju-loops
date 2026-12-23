// Whether a project is still being set up, asked in one place: the setup routes and their Undo change what the owner
// has confirmed only while it is.
import type { DatabaseSync } from 'node:sqlite';
import type { WordCode } from '../../shared/words.ts';
import { refusal } from '../http/refusal.ts';

/** The project's setup state; refuses when the project is not there. */
export function setupState(db: DatabaseSync, projectId: string): string {
  const p = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(projectId) as { setup_state: string } | undefined;
  if (!p) throw refusal(404, 'refusal_project_gone');
  return p.setup_state;
}

/** Refuses with `code` unless the project is being set up. */
export function stillSettingUp(db: DatabaseSync, projectId: string, code: WordCode): void {
  if (setupState(db, projectId) !== 'setting_up') throw refusal(409, code);
}

/** Refuses with `code` unless the project of this job is being set up. Call it in an undo's write, before anything is written. */
export function refuseUndoAfterSetup(db: DatabaseSync, jobId: string, code: WordCode): void {
  const p = db.prepare('SELECT p.setup_state FROM jobs j JOIN projects p ON p.id=j.project_id WHERE j.id=?').get(jobId) as { setup_state: string } | undefined;
  if (p?.setup_state !== 'setting_up') throw refusal(409, code);
}
