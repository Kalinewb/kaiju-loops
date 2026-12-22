// The product manager plans the next tasks from the goals (docs/design/screens.md, "People": 'when the queue runs low'): a
// running loop whose product manager is due is given a goals job, and the answer becomes tasks in triage (roles/goals.ts).
// Like the lead's job (lead-job.ts) it has no task.
//
// Nothing here is stored beyond the jobs that already exist, so what to do next is read from them. A run whose answer made no
// task is not repeated for nothing: the job keeps the goals it was asked about and, once answered, how many tasks it made.
// The next one waits until the goals differ, a task is merged, or a day has passed. A limit, a failure of the machine and a
// lost lease bring no answer, so only the usual wait between two runs holds them.
import type { DatabaseSync } from 'node:sqlite';
import type { Runs } from '../../shared/presets.ts';
import type { GoalsPayload, RoleJobResult } from '../../shared/runner-api.ts';
import { scheduleDue } from '../../shared/schedule.ts';
import type { EngineContext, Outbox } from './context.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { openJobs } from './machine-failed.ts';
import { GOALS_SCHEMA, applyGoals, buildGoalsPrompt } from './roles/goals.ts';
import { readSampleMarker } from './sample-projects.ts';
import { scheduleFacts } from './schedule-facts.ts';
import { PM_MAX_SECONDS, PM_MAX_USD, pmPerson } from './triage.ts';

/** How long an answer that made no task stands, when nothing else changes. */
const ASK_AGAIN_MS = 24 * 60 * 60_000;
/** A goals job belongs to no task, so it has no task's priority. */
const GOALS_JOB_PRIORITY = 0;

/** The jobs that plan tasks from the goals. */
export const GOALS_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='goals'";

/** How many goals jobs of the project are open (queued, or leased to a machine). */
export function openGoalsJobs(db: DatabaseSync, projectId: string): number {
  return openJobs(db, projectId, GOALS_JOBS);
}

type Goal = GoalsPayload['goals'][number];

/** The open goals a project works toward: its own and those for every project. */
function openGoals(db: DatabaseSync, projectId: string): Goal[] {
  return db.prepare("SELECT id, title FROM goals WHERE state='open' AND (project_id=? OR project_id IS NULL) ORDER BY rank, created_at, id")
    .all(projectId) as unknown as Goal[];
}

/** A stored JSON object, or an empty one for anything else, so that a damaged row never throws. */
function stored(text: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/** Are these the same goals by id and title, whatever their order? */
function sameGoals(asked: unknown, goals: Goal[]): boolean {
  if (!Array.isArray(asked)) return false;
  const names = (list: unknown[]) => JSON.stringify(list.map((g) => JSON.stringify([(g as Goal | null)?.id, (g as Goal | null)?.title])).sort());
  return names(asked) === names(goals);
}

interface LastJob { state: JobRow['state']; payload: string; result: string | null; created_at: number }

/** Did the last run answer with no task, and has nothing happened since that could change the answer? */
function nothingNewToAsk(db: DatabaseSync, projectId: string, last: LastJob, goals: Goal[], now: number): boolean {
  if (last.state !== 'done' || stored(last.result).tasks_made !== 0) return false;
  if (now - last.created_at >= ASK_AGAIN_MS) return false;
  if (db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND merged_at > ? LIMIT 1').get(projectId, last.created_at)) return false;
  return sameGoals(stored(last.payload).goals, goals);
}

/**
 * Is the product manager of this project to be asked for tasks now? Never for a sample project. The product manager is working
 * and may do more than read; the project has an open goal, no goals job is open and no task waits to be sorted; the person's
 * schedule says it is time (a person who runs always or when asked is never scheduled); and there is something new to ask.
 */
export function goalsDue(db: DatabaseSync, projectId: string, now: number): boolean {
  if (readSampleMarker(db)?.projects.includes(projectId)) return false;
  const pm = pmPerson(db, projectId);
  if (pm.id === null) return false;
  const p = db.prepare('SELECT working, may, runs, runs_arg FROM people WHERE id=?').get(pm.id) as { working: number; may: string; runs: string; runs_arg: number | null };
  if (p.working !== 1 || p.may === 'read') return false;
  const goals = openGoals(db, projectId);
  if (!goals.length || openGoalsJobs(db, projectId) > 0) return false;
  if (db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND stage='triage' LIMIT 1").get(projectId)) return false;
  const last = db.prepare(`SELECT state, payload, result, created_at FROM jobs WHERE project_id=? AND ${GOALS_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(projectId) as LastJob | undefined;
  if (!scheduleDue({ runs: p.runs as Runs, runs_arg: p.runs_arg }, scheduleFacts(db, projectId, now, last?.created_at ?? null))) return false;
  return !last || !nothingNewToAsk(db, projectId, last, goals, now);
}

/** Makes the goals job of a project and leases it to the machine at once. Returns null when there is nothing to plan from. */
export function startGoalsJob(ctx: EngineContext, ob: Outbox, projectId: string, machineId: string): JobRow | null {
  const { db } = ctx;
  const prompt = buildGoalsPrompt(db, projectId);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(projectId) as unknown as GoalsPayload['project'];
  const pm = pmPerson(db, projectId);
  const instructions = personInstructions(db, pm.id);
  const payload: GoalsPayload = {
    kind: 'role', role_name: 'goals', person_id: pm.id, project, prompt, schema: GOALS_SCHEMA, role: pm.role, max_seconds: PM_MAX_SECONDS, max_usd: PM_MAX_USD,
    goals: openGoals(db, projectId),
    ...(instructions ? { instructions } : {}),
  };
  const now = ctx.now();
  const id = createJob(db, { kind: 'role', projectId, machineId, priority: GOALS_JOB_PRIORITY, payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  return getJob(db, id)!;
}

type Done = { result: RoleJobResult } | { error: string };

/**
 * A goals job ended. An answer is applied (roles/goals.ts makes the tasks, or refuses it), and how many tasks came of it is
 * kept in the job's result; a run that gave no usable answer made none. A limit, a failure of the machine or a failed job
 * writes nothing. Call inside the transaction that ended the job.
 */
export function finishGoals(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  if (!('result' in done)) return;
  const { result } = done;
  if (result.outcome !== 'ok' && result.outcome !== 'error') return;
  let made = 0;
  if (result.outcome === 'ok') {
    const personId = stored(job.payload).person_id;
    // The screens are told through the outbox of the whole finish, so only after it has committed.
    const applied = applyGoals({ ...ctx, publish: (m) => ob.add(m.topic, m.project) }, job.project_id, result.answer,
      { personId: typeof personId === 'string' ? personId : undefined });
    if (applied.ok) made = applied.ids.length;
  }
  ctx.db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ ...result, tasks_made: made }), job.id);
}
