// Undo of a setup choice (a look, a part of the mock, a promise) keeps the rule of the route that made it: what the owner
// confirmed is changed only while the project is being set up.
import type { DatabaseSync } from 'node:sqlite';
import type { WordCode } from '../../shared/words.ts';
import { refusal } from '../http/refusal.ts';

/** Refuses with `code` unless the project of this job is being set up. Call it in an undo's write, before anything is written. */
export function refuseUndoAfterSetup(db: DatabaseSync, jobId: string, code: WordCode): void {
  const p = db.prepare('SELECT p.setup_state FROM jobs j JOIN projects p ON p.id=j.project_id WHERE j.id=?').get(jobId) as { setup_state: string } | undefined;
  if (p?.setup_state !== 'setting_up') throw refusal(409, code);
}
