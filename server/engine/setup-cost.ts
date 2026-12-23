// What one setup step of a project has cost so far: the start talk, reading a repository, the example screens, the mock
// and the promises. Every round counts, also one that failed, was lost or has been set aside, because it was paid for.
import type { DatabaseSync } from 'node:sqlite';

/** The dollars of every run of the project's jobs that `jobs` selects (START_JOBS and its like); 0 when there is none. */
export function setupCost(db: DatabaseSync, projectId: string, jobs: string): number {
  const { usd } = db.prepare(`SELECT COALESCE(sum(cost_usd), 0) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${jobs})`)
    .get(projectId) as { usd: number };
  return usd;
}

/**
 * The same sum as a step's answer gives it. `cost_partial` is there only when a run used tokens and reported no price (a
 * provider reached by an address reports none), so the sum leaves work out. A run that never got to work does not count.
 */
export function setupSpend(db: DatabaseSync, projectId: string, jobs: string): { cost_usd: number; cost_partial?: true } {
  const unpriced = db.prepare(`SELECT 1 FROM model_runs WHERE cost_usd IS NULL AND COALESCE(tokens_in, 0) + COALESCE(tokens_out, 0) > 0
    AND job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${jobs}) LIMIT 1`).get(projectId);
  return { cost_usd: setupCost(db, projectId, jobs), ...(unpriced ? { cost_partial: true as const } : {}) };
}
