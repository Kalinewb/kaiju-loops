// One count of failures of the machine in a row, shared by triage (triage.ts) and the split (split.ts), so the two rules
// cannot drift apart. docs/ARCHITECTURE.md "Retries and escalation": after ENV_FAILED_CAP of them no job is made for the task
// until it is changed (its `updated_at` moves).
import type { DatabaseSync } from 'node:sqlite';

/** A job's stored result. One that is missing, or valid JSON but not an object, counts as none: it has no fields. */
export function storedResult(raw: string | null | undefined): Record<string, unknown> {
  const parsed = raw ? JSON.parse(raw) as unknown : undefined;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

/**
 * How many runs of one kind of role job for this task ended in a failure of the machine in a row, newest first, since the
 * task was last changed: a job that failed, or ended with env_failed. A usable or refused answer ends the row; a usage limit
 * neither adds to it nor ends it; a lost lease is not looked at.
 *
 * `jobFilter` is the SQL fragment that picks the jobs (TRIAGE_JOBS or SPLIT_JOBS). It is a constant of the engine, never text
 * from a person.
 */
export function machineFailedInRow(db: DatabaseSync, taskId: string, jobFilter: string): number {
  const rows = db.prepare(`SELECT state, result FROM jobs WHERE task_id=? AND ${jobFilter} AND state IN ('done','failed')
    AND created_at >= (SELECT updated_at FROM tasks WHERE id=?) ORDER BY created_at DESC, rowid DESC`).all(taskId, taskId) as { state: string; result: string | null }[];
  let n = 0;
  for (const r of rows) {
    if (r.state === 'failed') { n++; continue; }
    const { outcome } = storedResult(r.result);
    if (outcome === 'env_failed') n++;
    else if (outcome !== 'limit') break;
  }
  return n;
}

/**
 * How many jobs of one kind of role job are open for the project: queued, or leased to a machine.
 *
 * `jobFilter` is the SQL fragment that picks the jobs (TRIAGE_JOBS or SPLIT_JOBS). It is a constant of the engine, never text
 * from a person.
 */
export function openJobs(db: DatabaseSync, projectId: string, jobFilter: string): number {
  return (db.prepare(`SELECT count(*) AS n FROM jobs WHERE project_id=? AND ${jobFilter} AND state IN ('queued','leased')`).get(projectId) as { n: number }).n;
}

/**
 * The newest job of one kind of role job for this task that has ended (done, failed or lost), or undefined when none has.
 *
 * `jobFilter` is the SQL fragment that picks the jobs (TRIAGE_JOBS or SPLIT_JOBS). It is a constant of the engine, never text
 * from a person.
 */
export function latestEndedJob(db: DatabaseSync, taskId: string, jobFilter: string): { state: string; ended_at: number | null; outcome: string | null } | undefined {
  return db.prepare(`SELECT state, ended_at, json_extract(result,'$.outcome') AS outcome FROM jobs WHERE task_id=? AND ${jobFilter}
    AND state IN ('done','failed','lost') ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(taskId) as { state: string; ended_at: number | null; outcome: string | null } | undefined;
}
