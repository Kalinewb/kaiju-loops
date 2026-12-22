// Reads a project's loops for the engine and the screens. Who takes what is decided in shared/loop-work.ts; here are the
// rows it is asked about, and the same questions as SQL for the queries that need them inside one statement.
//
// A project's work is taken by its 'build' and 'maintain' loops. An attempt with no loop, and a person with none, belong to
// the Build loop, the row whose id is the project's id (migration 10).
import type { DatabaseSync } from 'node:sqlite';
import { projectLoop } from '../../shared/loop-work.ts';
import type { WorkLoop } from '../../shared/loop-work.ts';

export interface EngineLoop extends WorkLoop { project_id: string; engineers_max: number; goal: string; started_at: number | null }

/** The jobs of the loops that take a project's work, as an SQL list. */
export const WORK_JOBS = "('build','maintain')";

/** Does a loop of the project, in one of these states, take its work? `project` is the SQL for the project's id. */
export const hasWorkLoop = (project: string, states = "'running'"): string =>
  `EXISTS (SELECT 1 FROM loops w WHERE w.project_id=${project} AND w.job IN ${WORK_JOBS} AND w.state IN (${states}))`;

/** The id of the project's running loop with this job that comes first, as SQL; NULL when none runs. */
const runningLoopSql = (project: string, job: 'build' | 'maintain'): string =>
  `(SELECT r.id FROM loops r WHERE r.project_id=${project} AND r.job='${job}' AND r.state='running' ORDER BY r.sort, r.id LIMIT 1)`;

/** The id of the loop whose limits the project's own work runs under (projectLoop), as SQL; the Build loop when none runs. */
export const projectLoopSql = (project: string): string => `coalesce(${runningLoopSql(project, 'build')}, ${runningLoopSql(project, 'maintain')}, ${project})`;

/** The id of the loop that built, or is building, the task's newest attempt, as SQL. `t` is the task's alias. */
export const builtBySql = (t: string): string =>
  `coalesce((SELECT a.loop_id FROM attempts a WHERE a.task_id=${t}.id ORDER BY a.n DESC LIMIT 1), ${t}.project_id)`;

/**
 * The id of the loop a task is shown with, as SQL. Started work is its attempt's loop's. Other work that is no new feature
 * is the maintenance loop's while that runs (loopFor); all the rest is the Build loop's.
 */
export const taskLoopSql = (t: string): string => `CASE WHEN ${t}.stage IN ('building','tests','review','merging') THEN ${builtBySql(t)}
  WHEN ${t}.stage='ready' AND ${t}.kind<>'feature' THEN coalesce(${runningLoopSql(`${t}.project_id`, 'maintain')}, ${t}.project_id)
  WHEN ${t}.stage='triage' THEN ${projectLoopSql(`${t}.project_id`)}
  ELSE ${t}.project_id END`;

export function loopsOf(db: DatabaseSync, projectId: string): EngineLoop[] {
  return db.prepare('SELECT id, project_id, job, state, sort, engineers_max, goal, started_at FROM loops WHERE project_id=? ORDER BY sort, id')
    .all(projectId) as unknown as EngineLoop[];
}

/** The loop whose limits the project's own work runs under now; null when no loop of the project takes work. */
export const projectLoopOf = (db: DatabaseSync, projectId: string): EngineLoop | null => projectLoop(loopsOf(db, projectId));

/** The projects on this machine that have a running loop, in key order, each with the loop whose limits their own work has. */
export function runningProjects(db: DatabaseSync, machineId: string): EngineLoop[] {
  const projects = db.prepare('SELECT id FROM projects WHERE machine_id=? ORDER BY key').all(machineId) as { id: string }[];
  return projects.flatMap((p) => projectLoopOf(db, p.id) ?? []);
}
