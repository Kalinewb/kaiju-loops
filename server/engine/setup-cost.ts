// What one setup step of a project has cost so far: the start talk, reading a repository, the example screens, the mock
// and the promises. Every round counts, also one that failed, was lost or has been set aside, because it was paid for.
import type { DatabaseSync } from 'node:sqlite';

/** The dollars of every run of the project's jobs that `jobs` selects (START_JOBS and its like); 0 when there is none. */
export function setupCost(db: DatabaseSync, projectId: string, jobs: string): number {
  const { usd } = db.prepare(`SELECT COALESCE(sum(cost_usd), 0) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${jobs})`)
    .get(projectId) as { usd: number };
  return usd;
}
