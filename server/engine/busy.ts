// How many engineers of a project are in use: the one count every claim measures against the machine's slots.
// The next role job is added here, once, so no claim leaves it out of its sum.
import type { DatabaseSync } from 'node:sqlite';
import { openGoalsJobs } from './goals-job.ts';
import { openLeadJobs } from './lead-job.ts';
import { openLookJobs } from './look-job.ts';
import { openSplitJobs } from './split.ts';
import { openTriageJobs } from './triage.ts';

/**
 * The engineers in use: tasks that are building or in review and not held by a limit or by the pace (`held`: their ids),
 * plus the open triage, split, lead, goals and look-around jobs. `leaving` names the kind of job the caller is itself about to start, which is not counted.
 */
export function busyEngineers(db: DatabaseSync, projectId: string, held: ReadonlySet<string>, leaving?: 'triage' | 'split' | 'lead' | 'goals' | 'look'): number {
  const tasks = (db.prepare("SELECT id FROM tasks WHERE project_id=? AND stage IN ('building','review')").all(projectId) as { id: string }[])
    .filter((t) => !held.has(t.id)).length;
  return tasks
    + (leaving === 'triage' ? 0 : openTriageJobs(db, projectId))
    + (leaving === 'split' ? 0 : openSplitJobs(db, projectId))
    + (leaving === 'lead' ? 0 : openLeadJobs(db, projectId))
    + (leaving === 'goals' ? 0 : openGoalsJobs(db, projectId))
    + (leaving === 'look' ? 0 : openLookJobs(db, projectId));
}
