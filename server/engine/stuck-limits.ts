// The one reader of the stuck limits a task is judged by: those stored on the loop that built, or is building, its newest
// attempt (loops.stuck_failures, loops.stuck_hours; builtBySql). The lead's prompt, the Now card and the task detail all
// judge "stuck" with what this returns, so one task never says two things. No loop row, NULL or an out-of-range value gives
// the default (shared/stuck.ts). Here too is how long a task has waited for a usage limit in its stage, which those three
// leave out of its hours.
import type { DatabaseSync } from 'node:sqlite';
import { readStuckLimits, type StuckLimits } from '../../shared/stuck.ts';
import { builtBySql } from './project-loops.ts';

/** A reader of tasks' stuck limits for one request: each loop's limits are read once, however many tasks it built. */
export function taskStuckLimitsReader(db: DatabaseSync): (taskId: string) => StuckLimits {
  const loopOf = db.prepare(`SELECT ${builtBySql('t')} AS id FROM tasks t WHERE t.id=?`);
  const limitsOf = db.prepare('SELECT stuck_failures, stuck_hours FROM loops WHERE id=?');
  const read = new Map<string, StuckLimits>();
  return (taskId) => {
    const loopId = (loopOf.get(taskId) as { id: string } | undefined)?.id ?? '';
    let limits = read.get(loopId);
    if (!limits) {
      const row = limitsOf.get(loopId) as { stuck_failures: number | null; stuck_hours: number | null } | undefined;
      read.set(loopId, limits = readStuckLimits({ sameFailures: row?.stuck_failures, stageHours: row?.stuck_hours }));
    }
    return limits;
  };
}

/** How long the task has waited for a usage limit since `stageSince`, and whether it waits for one now. */
export function limitWait(db: DatabaseSync, taskId: string, stageSince: number, now: number): { ms: number; open: boolean } {
  const row = db.prepare("SELECT coalesce(sum(coalesce(ended_at, ?) - started_at), 0) AS ms, count(*) - count(ended_at) AS open FROM phases WHERE task_id=? AND phase='waiting_limit' AND started_at >= ?")
    .get(now, taskId, stageSince) as { ms: number; open: number };
  return { ms: row.ms, open: row.open > 0 };
}
