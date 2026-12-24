// What a project still needs while its main line is red, besides its Critical and repair tasks (claim.ts starts them,
// apply.ts counts their failed checks). Ported from the loop's pick.py (red_line).
import type { DatabaseSync } from 'node:sqlite';

/**
 * The ids of the tasks that an urgent task of this project (Critical or repair, not merged or dropped) waits for, directly or
 * through other tasks. The chain does not go on through a merged or dropped task. UNION, so that a circle ends.
 */
export function neededWhileRed(db: DatabaseSync, projectId: string): Set<string> {
  const rows = db.prepare(`WITH RECURSIVE needed(id) AS (
      SELECT d.dep_id FROM tasks u JOIN task_deps d ON d.task_id = u.id JOIN tasks x ON x.id = d.dep_id
        WHERE u.project_id=? AND (u.priority='critical' OR u.kind='repair') AND u.stage NOT IN ('merged','dropped')
          AND x.stage NOT IN ('merged','dropped')
      UNION
      SELECT d.dep_id FROM needed n JOIN task_deps d ON d.task_id = n.id JOIN tasks x ON x.id = d.dep_id
        WHERE x.stage NOT IN ('merged','dropped')
    ) SELECT id FROM needed`).all(projectId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}
