// The facts a person's schedule is judged by (shared/schedule.ts), read from the database for one project.
import type { DatabaseSync } from 'node:sqlite';
import type { ScheduleFacts } from '../../shared/schedule.ts';

const count = (db: DatabaseSync, sql: string, ...args: (string | number)[]): number => (db.prepare(sql).get(...args) as { n: number }).n;

/** What happened in the project since the person last ran (everything, when they never did), and how full the queue and the ideas are. */
export function scheduleFacts(db: DatabaseSync, projectId: string, now: number, lastRunAt: number | null): ScheduleFacts {
  const since = lastRunAt ?? 0;
  return {
    now,
    lastRunAt,
    mergesSince: count(db, 'SELECT count(*) AS n FROM tasks WHERE project_id=? AND merged_at > ?', projectId, since),
    changesSince: count(db, "SELECT count(*) AS n FROM events WHERE project_id=? AND kind IN ('merged','reverted') AND at > ?", projectId, since),
    readyTasks: count(db, "SELECT count(*) AS n FROM tasks WHERE project_id=? AND stage='ready'", projectId),
    openIdeas: count(db, "SELECT count(*) AS n FROM ideas WHERE project_id=? AND state IN ('new','shaping')", projectId),
  };
}
