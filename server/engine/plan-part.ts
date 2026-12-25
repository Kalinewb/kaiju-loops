// The part of the owner's plan a task was planned for, for whoever is told it: the build, the review and the product
// manager's split. It is its own file so that the split's prompt need not import the payload code.
import type { DatabaseSync } from 'node:sqlite';

/**
 * The text of that part, or null. A part that is done still counts, since a late task for it may still run; a dropped one
 * does not, nor does an item that is not a part or belongs to another project than the task's.
 */
export function planPartText(db: DatabaseSync, taskId: string, projectId: string): string | null {
  const part = db.prepare(`SELECT i.text FROM task_plan_items l JOIN plan_items i ON i.id=l.plan_item_id
    WHERE l.task_id=? AND i.project_id=? AND i.kind='part' AND i.state<>'dropped'`).get(taskId, projectId) as { text: string } | undefined;
  return part ? part.text : null;
}
