// The one reader of a loop's stored stuck limits (loops.stuck_failures, loops.stuck_hours). The lead's prompt, the Now
// card and the task detail all judge "stuck" with what this returns, so one task never says two things. No loop row, NULL
// or an out-of-range value gives the default (shared/stuck.ts).
import type { DatabaseSync } from 'node:sqlite';
import { readStuckLimits, type StuckLimits } from '../../shared/stuck.ts';

export function loopStuckLimits(db: DatabaseSync, projectId: string): StuckLimits {
  const row = db.prepare('SELECT stuck_failures, stuck_hours FROM loops WHERE project_id=?').get(projectId) as
    { stuck_failures: number | null; stuck_hours: number | null } | undefined;
  return readStuckLimits({ sameFailures: row?.stuck_failures, stageHours: row?.stuck_hours });
}
