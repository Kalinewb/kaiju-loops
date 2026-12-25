/** What a task still waits for, for the claim (claim.ts) and for Plan's queue (routes/plan.ts). */
import type { DatabaseSync } from 'node:sqlite';

/** A dropped task never merges, so it holds nobody up. A task on hold still counts, because it can go on. */
const OPEN = "x.stage NOT IN ('merged','dropped')";

/**
 * Whether the open task `x` moves only when the owner does: it is on hold until they answer or decide, its shaping or split
 * was given up, or they keep it for themselves and nobody is working on it. A split that waits, a limit, a retry or a task
 * being built goes on by itself.
 */
const FOR_OWNER = `((x.stage='held' AND EXISTS (SELECT 1 FROM phases ph WHERE ph.task_id=x.id AND ph.ended_at IS NULL
      AND ph.cause_code IN ('held','held_stopped','held_for_ok','split_machine_stopped')))
    OR (x.stage='triage' AND EXISTS (SELECT 1 FROM phases ph WHERE ph.task_id=x.id AND ph.ended_at IS NULL
      AND ph.cause_code IN ('triage_stopped','triage_machine_stopped')))
    OR (x.assignee_owner=1 AND x.stage IN ('triage','ready','held')))`;

/** The ids of the tasks this task still waits for, in id order. */
export function openDeps(db: DatabaseSync, taskId: string): string[] {
  return (db.prepare(`SELECT d.dep_id FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=? AND ${OPEN} ORDER BY d.dep_id`)
    .all(taskId) as { dep_id: string }[]).map((d) => d.dep_id);
}

type Waiting = { id: string; title: string };

/**
 * Why a task waits for earlier ones, or null when it waits for none. When an earlier task waits for the owner the wait says
 * so. The direct earlier tasks are looked at first; only when none of them does, the chain below them is followed.
 */
export function depsWait(db: DatabaseSync, taskId: string): { code: 'waiting_deps' | 'waiting_deps_owner'; params: Record<string, string | number> } | null {
  const ids = openDeps(db, taskId);
  if (!ids.length) return null;
  const params = { deps: ids.join(', '), count: ids.length };
  const named = (found: Waiting[]) => ({ ...params, owner: found.map((o) => o.id).join(', '), n: found.length, title: found[0]!.title });
  const direct = db.prepare(`SELECT x.id, x.title FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=? AND ${FOR_OWNER}
    ORDER BY x.id`).all(taskId) as Waiting[];
  if (direct.length) return { code: 'waiting_deps_owner', params: named(direct) };
  // UNION drops a task already reached, so a circle of dependencies ends. The task itself is never counted.
  const further = db.prepare(`WITH RECURSIVE chain(id) AS (
      SELECT d.dep_id FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=?1 AND ${OPEN}
      UNION
      SELECT d.dep_id FROM chain c JOIN task_deps d ON d.task_id = c.id JOIN tasks x ON x.id = d.dep_id WHERE ${OPEN})
    SELECT x.id, x.title FROM chain c JOIN tasks x ON x.id = c.id WHERE x.id<>?1 AND ${FOR_OWNER} ORDER BY x.id`).all(taskId) as Waiting[];
  if (further.length) return { code: 'waiting_deps_owner', params: { ...named(further), further: 1 } };
  return { code: 'waiting_deps', params };
}
