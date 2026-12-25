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

/**
 * Why a task waits for earlier ones, or null when it waits for none. An earlier task on hold until the owner answers or
 * decides moves only when the owner does, so the wait says that. One held for the product manager's split, a limit or a
 * retry goes on by itself and does not count.
 */
export function depsWait(db: DatabaseSync, taskId: string): { code: 'waiting_deps' | 'waiting_deps_owner'; params: Record<string, string | number> } | null {
  const ids = openDeps(db, taskId);
  if (!ids.length) return null;
  const params = { deps: ids.join(', '), count: ids.length };
  const owner = db.prepare(`SELECT x.id, x.title FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=? AND x.stage='held'
    AND EXISTS (SELECT 1 FROM phases ph WHERE ph.task_id=x.id AND ph.ended_at IS NULL AND ph.cause_code IN ('held','held_stopped','held_for_ok'))
    ORDER BY x.id`).all(taskId) as { id: string; title: string }[];
  if (!owner.length) return { code: 'waiting_deps', params };
  return { code: 'waiting_deps_owner', params: { ...params, owner: owner.map((o) => o.id).join(', '), n: owner.length, title: owner[0]!.title } };
}
