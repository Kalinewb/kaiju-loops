/** What a task still waits for, for the claim (claim.ts) and for Plan's queue (routes/plan.ts). */
import type { DatabaseSync } from 'node:sqlite';

/**
 * The ids of the tasks this task still waits for, in id order. A dropped task never merges, so it holds nobody up. A task on
 * hold still counts, because it can go on.
 */
export function openDeps(db: DatabaseSync, taskId: string): string[] {
  return (db.prepare("SELECT d.dep_id FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=? AND x.stage NOT IN ('merged','dropped') ORDER BY d.dep_id")
    .all(taskId) as { dep_id: string }[]).map((d) => d.dep_id);
}
