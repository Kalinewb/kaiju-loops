// The product manager plans the next tasks from the goals (docs/design/screens.md, "People": 'when the queue runs low'), or,
// with no open goal, from the parts of the plan still to build: a running loop whose product manager is due is given a goals
// job, and the answer becomes tasks in triage (roles/goals.ts). Like the lead's job (lead-job.ts) it has no task.
//
// Nothing here is stored beyond the jobs that already exist, so what to do next is read from them. A run whose answer made no
// task is not repeated for nothing: the job keeps the goals it was asked about, a mark of the plan's open items and, once
// answered, how many tasks it made. The next one waits until the goals or those items differ, a task is merged, or a day has
// passed.
//
// A failure of the machine and a failed job bring no answer. After ENV_FAILED_CAP of them in a row the planning rests in the
// same way, and says so in an event of the project; before that, and after a limit or a lost lease, only the usual wait
// between two runs holds it. The row is counted from the stored jobs too: an answer ends it, and so does a change of the goals
// or of the plan, or a merged task, between two failures.
//
// The owner is told in an event of the project why the planning waits: too many tasks could not be sorted, an answer could
// not be used, or the runs keep failing. While it waits, goalsHeld gives that cause, for the line about who is at work.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ENV_FAILED_CAP } from '../../shared/flow.ts';
import type { Runs } from '../../shared/presets.ts';
import type { GoalsPayload, RoleJobResult } from '../../shared/runner-api.ts';
import { scheduleDue } from '../../shared/schedule.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import type { EngineContext, Outbox } from './context.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { openJobs } from './machine-failed.ts';
import { OPEN_GOAL, applyGoals, buildGoalsPrompt, goalsSchema, openParts, partsToBuildNow, plannedFrom } from './roles/goals.ts';
import { readSampleMarker } from './sample-projects.ts';
import { scheduleFacts } from './schedule-facts.ts';
import { insertEvent, systemEvent } from './system-event.ts';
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

/**
 * A mark of the project's open plan items, by id, kind, text and part number: it differs when one of them does, and not
 * when only their order does. undefined when there are none.
 */
function planMark(db: DatabaseSync, projectId: string): string | undefined {
  const items = db.prepare("SELECT id, kind, text, slice FROM plan_items WHERE project_id=? AND state='open' ORDER BY id").all(projectId);
  return items.length ? createHash('sha256').update(JSON.stringify(items)).digest('hex') : undefined;
}

/** What a run is asked about, as its job keeps it. */
type Asked = Pick<GoalsPayload, 'goals' | 'plan_mark'>;

function askedNow(db: DatabaseSync, projectId: string): Asked {
  const mark = planMark(db, projectId);
  return { goals: openGoals(db, projectId), ...(mark ? { plan_mark: mark } : {}) };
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

/** Was a task merged after `job` was made and up to `until`, or do the goals or the plan of `then` differ from the job's? */
function changedSince(db: DatabaseSync, projectId: string, job: LastJob, then: Record<string, unknown>, until: number): boolean {
  if (db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND merged_at > ? AND merged_at <= ? LIMIT 1').get(projectId, job.created_at, until)) return true;
  const asked = stored(job.payload);
  return !sameGoals(asked.goals, then.goals) || asked.plan_mark !== then.plan_mark;
}

/** Is `job` less than a day old, with nothing changed since that could bring another outcome? */
function stillStands(db: DatabaseSync, projectId: string, job: LastJob, asked: Asked, now: number): boolean {
  return now - job.created_at < ASK_AGAIN_MS && !changedSince(db, projectId, job, asked, now);
}

/** Did the last run answer with no task, and has nothing happened since that could change the answer? */
function nothingNewToAsk(db: DatabaseSync, projectId: string, last: LastJob, asked: Asked, now: number): boolean {
  return last.state === 'done' && stored(last.result).tasks_made === 0 && stillStands(db, projectId, last, asked, now);
}

/**
 * The goals runs of the project that failed in a row, newest first: how many, and the newest. A job that failed counts, as
 * does one that ended env_failed. An answer ends the row; a usage limit and a lost lease neither count nor end it. A failure
 * before which the goals or the plan were changed or a task was merged, seen from the next failure, is not of the same row.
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
    if (newer && changedSince(db, projectId, job, stored(newer.payload), newer.created_at)) break;
    newest ??= job;
    newer = job;
    n += 1;
  }
  return newest ? { n, newest } : null;
}

/** The row of failures the planning rests after now, or null when it does not rest. */
function failureRest(db: DatabaseSync, projectId: string, asked: Asked, now: number): { n: number; newest: LastJob } | null {
  const row = failedInRow(db, projectId);
  return row && row.n >= ENV_FAILED_CAP && stillStands(db, projectId, row.newest, asked, now) ? row : null;
}

/** The newest goals job of the project, whatever its state. */
function lastGoalsJob(db: DatabaseSync, projectId: string): LastJob | undefined {
  return db.prepare(`SELECT state, payload, result, created_at FROM jobs WHERE project_id=? AND ${GOALS_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(projectId) as LastJob | undefined;
}

interface Planner { runs: Runs; runs_arg: number | null }

/**
 * Who plans from the goals of a project: null when nothing is ever planned as things stand. That is so for a
 * sample project, without an open goal or an open part of the plan, and unless its product manager works, may do more than
 * read, and runs neither always nor only when asked (such a person is never scheduled).
 */
function planner(db: DatabaseSync, projectId: string): Planner | null {
  if (readSampleMarker(db)?.projects.includes(projectId)) return null;
  const pm = pmPerson(db, projectId);
  if (pm.id === null) return null;
  const p = db.prepare('SELECT working, may, runs, runs_arg FROM people WHERE id=?').get(pm.id) as { working: number; may: string; runs: Runs; runs_arg: number | null };
  if (p.working !== 1 || p.may === 'read' || p.runs === 'always' || p.runs === 'on_ask') return null;
  return openGoals(db, projectId).length || openParts(db, projectId).size ? { runs: p.runs, runs_arg: p.runs_arg } : null;
}

/** The project's tasks in triage that the owner does not keep, and those of them the product manager has given up on. */
function unsortedTasks(db: DatabaseSync, projectId: string): { all: string[]; givenUp: string[] } {
  const all = (db.prepare("SELECT id FROM tasks WHERE project_id=? AND stage='triage' AND assignee_owner=0").all(projectId) as { id: string }[]).map((t) => t.id);
  return { all, givenUp: all.filter((id) => gaveUp(db, id)) };
}

/**
 * Is the product manager of this project to be asked for tasks now? Never for a sample project. The product manager is working
 * and may do more than read; the project has an open goal or an open part of its plan, no goals job is open and no task
 * waits to be sorted; the person's schedule says it is time (a person who runs always or when asked is never scheduled); there
 * is something new to ask; and the planning does not rest after runs that failed.
 *
 * Which tasks in triage hold the planning back: one the owner keeps never does, since the product manager never sorts it
 * (triage.ts). One the product manager has given up on (gaveUp) does not either, since it is not asked about again until the
 * task changes; but with GAVE_UP_HOLDS_AT of those the planning is held. Every other task in triage holds it, also one that
 * waits for a usage limit or for its next try.
 */
export function goalsDue(db: DatabaseSync, projectId: string, now: number): boolean {
  const plan = planner(db, projectId);
  if (!plan || openGoalsJobs(db, projectId) > 0) return false;
  const { all, givenUp } = unsortedTasks(db, projectId);
  if (givenUp.length < all.length || givenUp.length >= GAVE_UP_HOLDS_AT) return false;
  const last = lastGoalsJob(db, projectId);
  if (!scheduleDue(plan, scheduleFacts(db, projectId, now, last?.created_at ?? null))) return false;
  const asked = askedNow(db, projectId);
  if (failureRest(db, projectId, asked, now)) return false;
  return !last || !nothingNewToAsk(db, projectId, last, asked, now);
}

/**
 * Why planning from the goals is held now, as a word code with its parameters; null when it is not held. It answers only when
 * planning would otherwise be due: someone plans, no goals job is open and the person's schedule says it is time. Of several
 * causes the first is named: tasks that could not be sorted, the rest after failures, a refused answer with nothing new to
 * ask since. It only reads.
 */
export function goalsHeld(db: DatabaseSync, projectId: string, now: number): { code: WordCode; params: WordParams } | null {
  const plan = planner(db, projectId);
  if (!plan || openGoalsJobs(db, projectId) > 0) return null;
  const last = lastGoalsJob(db, projectId);
  if (!scheduleDue(plan, scheduleFacts(db, projectId, now, last?.created_at ?? null))) return null;
  const asked = askedNow(db, projectId);
  const from = plannedFrom(asked.goals.length);
  const { givenUp } = unsortedTasks(db, projectId);
  if (givenUp.length >= GAVE_UP_HOLDS_AT) return { code: 'pm_goals_unsorted', params: { n: givenUp.length, ...from } };
  const rest = failureRest(db, projectId, asked, now);
  if (rest) {
    // A run that ended env_failed keeps its reason in `detail`, a failed job in `error` (report.ts).
    const kept = stored(rest.newest.result);
    const detail = kept.detail ?? kept.error;
    return { code: 'pm_goals_failed', params: { n: rest.n, detail: typeof detail === 'string' ? detail.slice(0, 500) : undefined, ...from } };
  }
  if (!last || !nothingNewToAsk(db, projectId, last, asked, now)) return null;
  const { refused } = stored(last.result);
  if (!refused) return null;
  // The job keeps the whole technical wording of the refusal; its reason is what follows the first colon.
  const tech = (refused as { tech?: unknown }).tech;
  const detail = typeof tech === 'string' && tech.includes(': ') ? tech.slice(tech.indexOf(': ') + 2) : undefined;
  return { code: 'pm_goals_refused', params: { detail, ...from } };
}

/**
 * Says in an event of the project that planning from the goals is now held, when the triage job that just ended made the
 * product manager give up on its task and so reached GAVE_UP_HOLDS_AT such tasks. A given-up task gets no further job, so
 * this is said once each time the number is reached. Call inside the transaction that ended the job.
 */
export function sayIfUnsortedHold(ctx: EngineContext, ob: Outbox, job: JobRow): void {
  const { db } = ctx;
  if (!job.task_id || !planner(db, job.project_id)) return;
  const { givenUp } = unsortedTasks(db, job.project_id);
  if (givenUp.length !== GAVE_UP_HOLDS_AT || !givenUp.includes(job.task_id)) return;
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(job.project_id) as { key: string };
  const text = words('pm_goals_unsorted', { n: givenUp.length, ...plannedFrom(openGoals(db, job.project_id).length) });
  systemEvent(db, { at: ctx.now(), projectId: job.project_id, taskId: null, kind: 'moved', text, data: {} });
  ob.add('events', key);
}

/** Makes the goals job of a project and leases it to the machine at once. Returns null when there is nothing to plan from. */
export function startGoalsJob(ctx: EngineContext, ob: Outbox, projectId: string, machineId: string): JobRow | null {
  const { db } = ctx;
  const prompt = buildGoalsPrompt(db, projectId);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(projectId) as unknown as GoalsPayload['project'];
  const pm = pmPerson(db, projectId);
  const instructions = personInstructions(db, pm.id);
  const parts = partsToBuildNow(db, projectId);
  const payload: GoalsPayload = {
    kind: 'role', role_name: 'goals', person_id: pm.id, project, prompt, schema: goalsSchema(db, projectId), role: pm.role, max_seconds: PM_MAX_SECONDS, max_usd: PM_MAX_USD,
    ...askedNow(db, projectId),
    ...(parts.length ? { parts } : {}),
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
  const asked = askedNow(db, projectId);
  const rest = failureRest(db, projectId, asked, now);
  if (!rest) return;
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(projectId) as { key: string };
  const text = words('pm_goals_failed', { n: rest.n, detail: detail?.slice(0, 500), ...plannedFrom(asked.goals.length) });
  systemEvent(db, { at: now, projectId, taskId: null, kind: 'moved', text, data: { failed: rest.n } });
  ob.add('events', key);
}

/** A run that gave no usable answer: says so in an event of the project, by the product manager, and returns that wording. */
function sayNoAnswer(ctx: EngineContext, ob: Outbox, projectId: string, personId: string | undefined, detail: string | undefined) {
  const { db } = ctx;
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(projectId) as { key: string };
  const text = words('pm_goals_refused', {
    detail: `the product manager gave no usable answer${detail ? `: ${detail.slice(0, 500)}` : ''}`, ...plannedFrom(openGoals(db, projectId).length),
  });
  insertEvent(db, {
    at: ctx.now(), projectId, taskId: null, actorKind: personId ? 'person' : 'system', actorId: personId ?? null, kind: 'moved', text, plainBy: 'template', data: {},
  });
  ob.add('events', key);
  return text;
}

/**
 * A goals job ended. An answer is applied (roles/goals.ts makes the tasks, or refuses it), and how many tasks came of it is
 * kept in the job's result, with the reason when the answer was refused; a run that gave no usable answer is refused too,
 * and says so in an event. A limit writes nothing. A failure of the machine or a failed job writes nothing but the event
 * that says the planning rests. Call inside the transaction that ended the job.
 */
export function finishGoals(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  if (!('result' in done)) return sayIfItRests(ctx, ob, job.project_id, done.error);
  const { result } = done;
  if (result.outcome === 'env_failed') return sayIfItRests(ctx, ob, job.project_id, result.detail);
  if (result.outcome !== 'ok' && result.outcome !== 'error') return;
  const { person_id: stamped, schema, parts } = stored(job.payload);
  const personId = typeof stamped === 'string' ? stamped : undefined;
  let made = 0;
  let refusal: { code: string; tech: string } | undefined;
  if (result.outcome === 'ok') {
    // The screens are told through the outbox of the whole finish, so only after it has committed.
    const applied = applyGoals({ ...ctx, publish: (m) => ob.add(m.topic, m.project) }, job.project_id, result.answer, { personId, schema, parts });
    if (applied.ok) made = applied.ids.length;
    else refusal = applied;
  } else {
    refusal = sayNoAnswer(ctx, ob, job.project_id, personId, result.detail);
  }
  const kept = { ...result, tasks_made: made, ...(refusal ? { refused: { code: refusal.code, tech: refusal.tech } } : {}) };
  ctx.db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(kept), job.id);
}
