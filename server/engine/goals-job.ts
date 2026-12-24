// The product manager plans the next tasks from the goals (docs/design/screens.md, "People": 'when the queue runs low'): a
// running loop whose product manager is due is given a goals job, and the answer becomes tasks in triage (roles/goals.ts).
// Like the lead's job (lead-job.ts) it has no task.
//
// Nothing here is stored beyond the jobs that already exist, so what to do next is read from them. A run whose answer made no
// task is not repeated for nothing: the job keeps the goals it was asked about and, once answered, how many tasks it made.
// The next one waits until the goals differ, a task is merged, or a day has passed.
//
// A failure of the machine and a failed job bring no answer. After ENV_FAILED_CAP of them in a row the planning rests in the
// same way, and says so in an event of the project; before that, and after a limit or a lost lease, only the usual wait
// between two runs holds it. The row is counted from the stored jobs too: an answer ends it, and so does a change of the goals
// or a merged task between two failures.
import type { DatabaseSync } from 'node:sqlite';
import { ENV_FAILED_CAP } from '../../shared/flow.ts';
import type { Runs } from '../../shared/presets.ts';
import type { GoalsPayload, RoleJobResult } from '../../shared/runner-api.ts';
import { scheduleDue } from '../../shared/schedule.ts';
import { words } from '../../shared/words.ts';
import type { EngineContext, Outbox } from './context.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { openJobs } from './machine-failed.ts';
import { GOALS_SCHEMA, OPEN_GOAL, applyGoals, buildGoalsPrompt } from './roles/goals.ts';
import { readSampleMarker } from './sample-projects.ts';
import { scheduleFacts } from './schedule-facts.ts';
import { systemEvent } from './system-event.ts';
import { PM_MAX_SECONDS, PM_MAX_USD, gaveUp, pmPerson } from './triage.ts';

/** How long an answer that made no task, or a rest after failures, stands when nothing else changes. */
const ASK_AGAIN_MS = 24 * 60 * 60_000;
/** A goals job belongs to no task, so it has no task's priority. */
const GOALS_JOB_PRIORITY = 0;
/**
 * With this many tasks in triage that the product manager has given up on, nothing more is planned. One or two such tasks are
 * tasks it could not sort; this many suggest its answers are always refused, and it must not then fill the board with new
 * tasks that it cannot sort either.
 */
const GAVE_UP_HOLDS_AT = 3;

/** The jobs that plan tasks from the goals. */
export const GOALS_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='goals'";

/** How many goals jobs of the project are open (queued, or leased to a machine). */
export function openGoalsJobs(db: DatabaseSync, projectId: string): number {
  return openJobs(db, projectId, GOALS_JOBS);
}

type Goal = GoalsPayload['goals'][number];

/** The open goals a project works toward: its own and those for every project. */
function openGoals(db: DatabaseSync, projectId: string): Goal[] {
  return db.prepare(`SELECT id, title FROM goals WHERE ${OPEN_GOAL} ORDER BY rank, created_at, id`)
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
function sameGoals(asked: unknown, goals: unknown): boolean {
  if (!Array.isArray(asked) || !Array.isArray(goals)) return false;
  const names = (list: unknown[]) => JSON.stringify(list.map((g) => JSON.stringify([(g as Goal | null)?.id, (g as Goal | null)?.title])).sort());
  return names(asked) === names(goals);
}

interface LastJob { state: JobRow['state']; payload: string; result: string | null; created_at: number }

/** Was a task merged after `job` was made and up to `until`, or do `goals` differ from those the job was asked about? */
function changedSince(db: DatabaseSync, projectId: string, job: LastJob, goals: unknown, until: number): boolean {
  if (db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND merged_at > ? AND merged_at <= ? LIMIT 1').get(projectId, job.created_at, until)) return true;
  return !sameGoals(stored(job.payload).goals, goals);
}

/** Is `job` less than a day old, with nothing changed since that could bring another outcome? */
function stillStands(db: DatabaseSync, projectId: string, job: LastJob, goals: Goal[], now: number): boolean {
  return now - job.created_at < ASK_AGAIN_MS && !changedSince(db, projectId, job, goals, now);
}

/** Did the last run answer with no task, and has nothing happened since that could change the answer? */
function nothingNewToAsk(db: DatabaseSync, projectId: string, last: LastJob, goals: Goal[], now: number): boolean {
  return last.state === 'done' && stored(last.result).tasks_made === 0 && stillStands(db, projectId, last, goals, now);
}

/**
 * The goals runs of the project that failed in a row, newest first: how many, and the newest. A job that failed counts, as
 * does one that ended env_failed. An answer ends the row; a usage limit and a lost lease neither count nor end it. A failure
 * before which the goals were changed or a task was merged, seen from the next failure, is not of the same row.
 */
function failedInRow(db: DatabaseSync, projectId: string): { n: number; newest: LastJob } | null {
  const jobs = db.prepare(`SELECT state, payload, result, created_at FROM jobs WHERE project_id=? AND ${GOALS_JOBS} AND state IN ('done','failed')
    ORDER BY created_at DESC, rowid DESC`).iterate(projectId) as unknown as Iterable<LastJob>;
  let n = 0;
  let newest: LastJob | undefined;
  let newer: LastJob | undefined;
  for (const job of jobs) {
    const { outcome } = stored(job.result);
    if (job.state !== 'failed' && outcome !== 'env_failed') {
      if (outcome === 'ok' || outcome === 'error') break;
      continue;
    }
    if (newer && changedSince(db, projectId, job, stored(newer.payload).goals, newer.created_at)) break;
    newest ??= job;
    newer = job;
    n += 1;
  }
  return newest ? { n, newest } : null;
}

/** The row of failures the planning rests after now, or null when it does not rest. */
function failureRest(db: DatabaseSync, projectId: string, goals: Goal[], now: number): { n: number; newest: LastJob } | null {
  const row = failedInRow(db, projectId);
  return row && row.n >= ENV_FAILED_CAP && stillStands(db, projectId, row.newest, goals, now) ? row : null;
}

/**
 * Is the product manager of this project to be asked for tasks now? Never for a sample project. The product manager is working
 * and may do more than read; the project has an open goal, no goals job is open and no task waits to be sorted; the person's
 * schedule says it is time (a person who runs always or when asked is never scheduled); there is something new to ask; and the
 * planning does not rest after runs that failed.
 *
 * Which tasks in triage hold the planning back: one the owner keeps never does, since the product manager never sorts it
 * (triage.ts). One the product manager has given up on (gaveUp) does not either, since it is not asked about again until the
 * task changes; but with GAVE_UP_HOLDS_AT of those the planning is held. Every other task in triage holds it, also one that
 * waits for a usage limit or for its next try.
 */
export function goalsDue(db: DatabaseSync, projectId: string, now: number): boolean {
  if (readSampleMarker(db)?.projects.includes(projectId)) return false;
  const pm = pmPerson(db, projectId);
  if (pm.id === null) return false;
  const p = db.prepare('SELECT working, may, runs, runs_arg FROM people WHERE id=?').get(pm.id) as { working: number; may: string; runs: string; runs_arg: number | null };
  if (p.working !== 1 || p.may === 'read') return false;
  const goals = openGoals(db, projectId);
  if (!goals.length || openGoalsJobs(db, projectId) > 0) return false;
  const unsorted = db.prepare("SELECT id FROM tasks WHERE project_id=? AND stage='triage' AND assignee_owner=0").all(projectId) as { id: string }[];
  const givenUp = unsorted.filter((t) => gaveUp(db, t.id)).length;
  if (givenUp < unsorted.length || givenUp >= GAVE_UP_HOLDS_AT) return false;
  const last = db.prepare(`SELECT state, payload, result, created_at FROM jobs WHERE project_id=? AND ${GOALS_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(projectId) as LastJob | undefined;
  if (!scheduleDue({ runs: p.runs as Runs, runs_arg: p.runs_arg }, scheduleFacts(db, projectId, now, last?.created_at ?? null))) return false;
  if (failureRest(db, projectId, goals, now)) return false;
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

/** Says in an event of the project that the failure just stored makes the planning rest, when it does. */
function sayIfItRests(ctx: EngineContext, ob: Outbox, projectId: string, detail: string | undefined): void {
  const { db } = ctx;
  const now = ctx.now();
  const rest = failureRest(db, projectId, openGoals(db, projectId), now);
  if (!rest) return;
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(projectId) as { key: string };
  const text = words('pm_goals_failed', { n: rest.n, detail: detail?.slice(0, 500) });
  systemEvent(db, { at: now, projectId, taskId: null, kind: 'moved', text, data: { failed: rest.n } });
  ob.add('events', key);
}

/**
 * A goals job ended. An answer is applied (roles/goals.ts makes the tasks, or refuses it), and how many tasks came of it is
 * kept in the job's result; a run that gave no usable answer made none. A limit writes nothing. A failure of the machine or a
 * failed job writes nothing but the event that says the planning rests. Call inside the transaction that ended the job.
 */
export function finishGoals(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  if (!('result' in done)) return sayIfItRests(ctx, ob, job.project_id, done.error);
  const { result } = done;
  if (result.outcome === 'env_failed') return sayIfItRests(ctx, ob, job.project_id, result.detail);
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
