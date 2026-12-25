// Triage runs (docs/ARCHITECTURE.md sections 4 and 5): a task in triage is given to the product manager as a role job, and
// the answer shapes it (roles/pm.ts decides what an answer may change). This file makes and finishes those jobs.
//
// Nothing here is stored beyond the jobs and phases that already exist, so what to do next is read from them:
//  - at most one triage job is open for a project;
//  - a refused or unusable answer writes only an open waiting phase with its cause, and after TRIAGE_MAX_REFUSED of them in
//    a row no job is made for the task until the task is changed (its `updated_at` moves);
//  - a usage limit or a failure of the machine is not refused, and the next try waits (a limit: the reset time, or the
//    provider's 15 minutes of hold.ts when none was given, and only while the product manager works with the provider it
//    was hit on; a failure of the machine: 5 minutes); but after ENV_FAILED_CAP failures of the machine in a row no job is
//    made for the task until it is changed either.
// A paused project's ideas are still shaped (shapesWhilePaused), at most PAUSED_SHAPINGS_MAX runs in PAUSED_WINDOW_MS:
// such a job says `while_paused` in its stored payload, so that they can be counted.
// A task in triage that the owner keeps (assignee_owner=1) is left alone: it gets no job, and a job that was running when
// the owner took it changes neither the task nor its idea, however it ends. The task only gets its ordinary wait back.
// Handed back to the lead, it is given to the product manager again.
import type { DatabaseSync } from 'node:sqlite';
import { ENV_FAILED_CAP } from '../../shared/flow.ts';
import type { PhaseSpec } from '../../shared/flow.ts';
import type { RoleInfo, RoleJobResult, RolePayload, Tier, Effort } from '../../shared/runner-api.ts';
import { record } from '../changes.ts';
import { getTask, setPhase } from './apply.ts';
import type { TaskRow } from './apply.ts';
import type { EngineContext, Outbox } from './context.ts';
import { limitHold, limitedJobHold, providerHold, providerHolds, providerOfWork, retryHold } from './hold.ts';
import type { EndedLimitedJob, Hold } from './hold.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import { latestEndedJob, machineFailedInRow as sharedMachineFailedInRow, openJobs } from './machine-failed.ts';
import type { JobRow } from './jobs.ts';
import { jobPriority, modelFor } from './payload.ts';
import { hasWorkLoop } from './project-loops.ts';
import { buildTriagePrompt, applyTriage, triageSchema, triageWords } from './roles/pm.ts';
import type { TriageText } from './roles/pm.ts';
import { PM_TEMPLATES } from './roles/split.ts';
import { readSampleMarker } from './sample-projects.ts';
import { WAITING_PM } from './waiting.ts';

/** After this many refused or unusable answers in a row a task gets no more triage jobs until it is changed. */
export const TRIAGE_MAX_REFUSED = 3;
/** The most one triage run may take and cost. */
export const PM_MAX_SECONDS = 10 * 60;
export const PM_MAX_USD = 2;
/** While a project's loop is paused: the most shaping runs for it that may start within PAUSED_WINDOW_MS. */
export const PAUSED_SHAPINGS_MAX = 10;
export const PAUSED_WINDOW_MS = 24 * 3_600_000;

/** The jobs of the product manager's triage. */
export const TRIAGE_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='pm'";

interface RolePerson { id: string | null; role: RoleInfo }

/**
 * Who does a role of a project and with what: its person made from the template of that name, a working one first. A project
 * without one has no provider named, so the machine's own default is used. The product manager's triage and the lead's
 * runs both find their person here.
 */
export function personOfTemplate(db: DatabaseSync, projectId: string, template: string): RolePerson {
  return personOfAnyTemplate(db, projectId, [template]);
}

function personOfAnyTemplate(db: DatabaseSync, projectId: string, templates: readonly string[]): RolePerson {
  const p = db.prepare(`SELECT p.id, p.model_id, p.model_tier, p.effort, v.kind, v.models FROM people p LEFT JOIN providers v ON v.id = p.provider_id
    WHERE p.project_id=? AND p.template IN (${templates.map(() => '?').join(',')}) ORDER BY p.working DESC, p.sort, p.id LIMIT 1`).get(projectId, ...templates) as
    { id: string; model_id: string | null; model_tier: Tier; effort: Effort; kind: string | null; models: string | null } | undefined;
  if (!p) return { id: null, role: { provider_kind: null, model: null, tier: 'standard', effort: 'medium' } };
  const listed = modelFor(p.kind, p.models, p.model_tier);
  return { id: p.id, role: { provider_kind: p.kind, model: p.model_id ?? listed ?? null, tier: p.model_tier, effort: p.effort } };
}

/** Who does the triage of a project and with what: its product manager, made from the 'product-manager' template (PM_TEMPLATES). */
export const pmPerson = (db: DatabaseSync, projectId: string): RolePerson => personOfAnyTemplate(db, projectId, PM_TEMPLATES);

/** How many triage jobs of the project are open (queued, or leased to a machine). */
export function openTriageJobs(db: DatabaseSync, projectId: string): number {
  return openJobs(db, projectId, TRIAGE_JOBS);
}

/**
 * How many answers for this task were refused or unusable in a row, newest first, since the task was last changed.
 * A limit, a failure of the machine and a lost lease neither add to the row nor end it; an answer that was used ends it.
 */
export function refusedInRow(db: DatabaseSync, taskId: string): number {
  const rows = db.prepare(`SELECT state, result FROM jobs WHERE task_id=? AND ${TRIAGE_JOBS} AND state IN ('done','failed')
    AND created_at >= (SELECT updated_at FROM tasks WHERE id=?) ORDER BY created_at DESC, rowid DESC`).all(taskId, taskId) as { state: string; result: string | null }[];
  let n = 0;
  for (const r of rows) {
    // A stored result that is not an object (a damaged row) counts as an empty one.
    const value: unknown = JSON.parse(r.result || 'null');
    const result = (value && typeof value === 'object' ? value : {}) as { outcome?: string; refused?: unknown };
    if (result.refused) n++;
    else if (r.state === 'done' && result.outcome !== 'limit' && result.outcome !== 'env_failed') break;
  }
  return n;
}

/**
 * How many triage runs of this task ended in a failure of the machine in a row, newest first, since the task was last
 * changed: a job that failed, or ended with env_failed. A usable or refused answer ends the row; a usage limit and a lost
 * lease neither add to it nor end it.
 */
export function machineFailedInRow(db: DatabaseSync, taskId: string): number {
  return sharedMachineFailedInRow(db, taskId, TRIAGE_JOBS);
}


/**
 * Until when new triage work waits, and what to show meanwhile. A usage limit holds the whole project until the reset time,
 * or for the provider's 15 minutes (LIMIT_FALLBACK_MS) when none was given, but only while its product manager works with
 * the provider the limit was hit on (providerHold of hold.ts): moved to another, triage goes on at once, and moved back,
 * the limit holds again. A failure of the machine holds the task that was running for 5 minutes (RETRY_AFTER_MS), whoever
 * the product manager works with. A lost lease holds nothing.
 */
export function triageHold(db: DatabaseSync, task: { id: string; project_id: string }, now: number): Hold | undefined {
  // Every limit of the project is read: the newest ones may be of a provider the product manager has since left.
  const limited = (db.prepare(`SELECT id AS job_id, json_extract(payload,'$.role.provider_kind') AS kind, json_extract(payload,'$.person_id') AS person_id,
      json_extract(payload,'$.provider_id') AS provider_id, ended_at, json_extract(result,'$.limit.resets_at') AS resets_at, json_extract(result,'$.limit.window') AS window
    FROM jobs WHERE project_id=? AND ${TRIAGE_JOBS} AND state='done' AND json_extract(result,'$.outcome')='limit' ORDER BY ended_at DESC, rowid DESC`)
    .all(task.project_id) as unknown as EndedLimitedJob[])
    .filter((l) => limitHold(l.ended_at, l.resets_at, l.window).until > now);
  let hold: Hold | undefined;
  if (limited.length) {
    const pm = pmPerson(db, task.project_id);
    hold = providerHold(limited.map((l) => limitedJobHold(db, l)), providerOfWork(db, pm.id, pm.role.provider_kind));
  }
  const last = latestEndedJob(db, task.id, TRIAGE_JOBS);
  if (last && last.ended_at !== null && (last.state === 'failed' || (last.state === 'done' && last.outcome === 'env_failed'))) {
    const rest = retryHold(last.ended_at);
    if (rest.until > now && (!hold || rest.until > hold.until)) hold = rest;
  }
  return hold;
}

/**
 * The usage limit that holds the shaping of this task at `now`, or null: the longer of triageHold, when that is a limit, and
 * the limit of the product manager's provider on the project's machine, whatever work hit it (as takeTriage asks). The rest
 * after a failure of the machine and the pace are no part of it. Null while the product manager has this task's job, and for
 * a project with no computer chosen, where the reset would start nothing. Reads only.
 */
export function shapingLimit(db: DatabaseSync, task: { id: string; project_id: string }, now: number): Hold | null {
  if (db.prepare(`SELECT 1 FROM jobs WHERE task_id=? AND ${TRIAGE_JOBS} AND state IN ('queued','leased')`).get(task.id)) return null;
  const { machine_id } = db.prepare('SELECT machine_id FROM projects WHERE id=?').get(task.project_id) as { machine_id: string | null };
  if (machine_id === null) return null;
  const own = triageHold(db, task, now);
  const triage = own?.phase.cause?.code === 'waiting_limit' ? own : undefined;
  const pm = pmPerson(db, task.project_id);
  const provider = providerHold(providerHolds(db, machine_id, now), providerOfWork(db, pm.id, pm.role.provider_kind));
  return (provider && (!triage || provider.until > triage.until) ? provider : triage) ?? null;
}

/** The project's tasks in triage that the owner does not keep, the oldest first; with `ideasOnly`, those made from an idea the owner sent or shaped. */
function inTriage(db: DatabaseSync, projectId: string, ideasOnly: boolean): TaskRow[] {
  const fromIdea = ideasOnly ? " AND source='idea' AND EXISTS (SELECT 1 FROM ideas i WHERE i.id = tasks.source_ref)" : '';
  return db.prepare(`SELECT * FROM tasks WHERE project_id=? AND stage='triage' AND assignee_owner=0${fromIdea} ORDER BY created_at, seq, id`).all(projectId) as TaskRow[];
}

/** Has the product manager stopped asking about this task until it is changed? */
export const gaveUp = (db: DatabaseSync, taskId: string): boolean => refusedInRow(db, taskId) >= TRIAGE_MAX_REFUSED || machineFailedInRow(db, taskId) >= ENV_FAILED_CAP;

/** The oldest task of the project in triage that may be given to the product manager now; `ideasOnly` as in inTriage. */
export function nextTriageTask(db: DatabaseSync, projectId: string, now: number, ideasOnly = false): TaskRow | undefined {
  return inTriage(db, projectId, ideasOnly).find((t) => !gaveUp(db, t.id) && !triageHold(db, t, now));
}

/**
 * Are the project's ideas shaped although it is paused? Paused means that no 'build' and no 'maintain' loop of it runs.
 * Its setup is finished, a loop of it was started and is now stopped or stopping, it has a computer, and it is not part of
 * the sample data. A maintenance loop that was never started does not count as one.
 */
export function shapesWhilePaused(db: DatabaseSync, projectId: string): boolean {
  const paused = db.prepare(`SELECT 1 FROM projects p JOIN loops l ON l.project_id=p.id
    WHERE p.id=? AND p.setup_state='ready' AND p.machine_id IS NOT NULL AND NOT ${hasWorkLoop('p.id')}
      AND (l.job='build' AND l.state IN ('stopped','stopping') OR l.job='maintain' AND (l.state='stopping' OR l.state='stopped' AND l.started_at IS NOT NULL))`)
    .get(projectId) !== undefined;
  return paused && !readSampleMarker(db)?.projects.includes(projectId);
}

/** How many shaping runs started for the project while it was paused, within the last PAUSED_WINDOW_MS. */
export function pausedShapings(db: DatabaseSync, projectId: string, now: number): number {
  return (db.prepare(`SELECT count(*) AS n FROM jobs WHERE project_id=? AND ${TRIAGE_JOBS} AND json_extract(payload,'$.while_paused') AND created_at > ?`)
    .get(projectId, now - PAUSED_WINDOW_MS) as { n: number }).n;
}

/**
 * Must this idea's task of a paused project wait for the limit: are the runs already made, with those the older ideas
 * will take first, as many as the window allows? Never while the product manager has its job.
 */
export function shapedTomorrow(db: DatabaseSync, projectId: string, taskId: string, now: number): boolean {
  const open = new Set((db.prepare(`SELECT task_id FROM jobs WHERE project_id=? AND ${TRIAGE_JOBS} AND state IN ('queued','leased')`)
    .all(projectId) as { task_id: string }[]).map((j) => j.task_id));
  const ahead = inTriage(db, projectId, true).filter((t) => !open.has(t.id) && !gaveUp(db, t.id)).findIndex((t) => t.id === taskId);
  return ahead >= 0 && pausedShapings(db, projectId, now) + ahead >= PAUSED_SHAPINGS_MAX;
}

/**
 * Makes the triage job of a task and leases it to the machine at once. The wait the task showed (a limit, a refused answer)
 * ends with it. Returns null when the task is no longer in triage. `whilePaused` marks the job as one of a paused project,
 * which counts towards its limit (pausedShapings).
 */
export function startTriageJob(ctx: EngineContext, ob: Outbox, task: TaskRow, machineId: string, whilePaused = false): JobRow | null {
  const { db } = ctx;
  const prompt = buildTriagePrompt(db, task.id);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(task.project_id) as unknown as RolePayload['project'];
  const pm = pmPerson(db, task.project_id);
  const instructions = personInstructions(db, pm.id);
  const payload: RolePayload = {
    kind: 'role', role_name: 'pm', person_id: pm.id, project, task: { id: task.id, title: task.title },
    prompt, schema: triageSchema(db, task), role: pm.role, max_seconds: PM_MAX_SECONDS, max_usd: PM_MAX_USD,
    ...(instructions ? { instructions } : {}),
    ...(whilePaused ? { while_paused: true } : {}),
  };
  const now = ctx.now();
  const id = createJob(db, { kind: 'role', projectId: task.project_id, taskId: task.id, machineId, priority: jobPriority(task), payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  if (setPhase(db, task, null, now)) ob.add('tasks', project.key);
  return getJob(db, id)!;
}

type Done = { result: RoleJobResult } | { error: string };

/**
 * A triage job ended. A usable answer is applied (roles/pm.ts), and for a task that came from an idea the idea is shaped,
 * or dropped when the decision was never. A refused or unusable answer changes nothing but the open wait; a limit or a
 * failure of the machine only shows how long the next try waits. Call inside the transaction that ended the job.
 */
export function finishTriage(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  const { db } = ctx;
  const task = job.task_id ? getTask(db, job.task_id) : undefined;
  // Sorted by hand while the product manager worked: nothing to write.
  if (!task || task.stage !== 'triage') return;
  const now = ctx.now();
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(task.project_id) as { key: string };
  // The owner took the task while the product manager worked: the answer is not used. startTriageJob had ended the wait.
  if (task.assignee_owner === 1) {
    if (setPhase(db, task, WAITING_PM, now)) ob.add('tasks', key);
    return;
  }
  const result = 'result' in done ? done.result : undefined;

  if (!result || result.outcome === 'limit' || result.outcome === 'env_failed') {
    const failed = machineFailedInRow(db, task.id);
    if (failed >= ENV_FAILED_CAP) {
      // Every wait has a cause: this one says why no more tries are made, and it stays until the task is changed.
      const last = 'error' in done ? done.error : result?.detail;
      const stopped: PhaseSpec = { phase: 'waiting_start', cause: { code: 'triage_machine_stopped', params: { n: failed, last: last ? last.slice(0, 500) : undefined } } };
      if (setPhase(db, task, stopped, now)) ob.add('tasks', key);
      return;
    }
    // No hold after a limit: the product manager was moved off that provider while the run was under way.
    const wait = triageHold(db, task, now)?.phase ?? (result?.outcome === 'limit' ? WAITING_PM : undefined);
    if (wait && setPhase(db, task, wait, now)) ob.add('tasks', key);
    return;
  }

  let refusal: TriageText;
  if (result.outcome === 'ok') {
    // The screens are told through the outbox of the whole finish, so only after it has committed.
    const applied = applyTriage({ ...ctx, publish: (m) => ob.add(m.topic, m.project) }, task.id, result.answer);
    if (applied.ok) {
      if (task.source === 'idea' && typeof task.source_ref === 'string') shapeIdea(db, ob, task.source_ref, applied.stage === 'dropped' ? 'dropped' : 'shaped');
      return;
    }
    refusal = applied;
  } else {
    refusal = triageWords('triage_invalid', { detail: `the product manager gave no usable answer${result.detail ? `: ${result.detail.slice(0, 500)}` : ''}` });
  }

  db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ ...result, refused: { code: refusal.code, tech: refusal.tech } }), job.id);
  const n = refusedInRow(db, task.id);
  const params = { n, max: TRIAGE_MAX_REFUSED, why: refusal.tech.slice(0, 500), reason: refusal.plain };
  const wait: PhaseSpec = { phase: 'waiting_start', cause: { code: n >= TRIAGE_MAX_REFUSED ? 'triage_stopped' : 'waiting_triage', params } };
  if (setPhase(db, task, wait, now)) ob.add('tasks', key);
}

/** The idea a task came from follows it: shaped, or dropped. One the owner already sorted is left as it is. */
function shapeIdea(db: DatabaseSync, ob: Outbox, ideaId: string, state: 'shaped' | 'dropped'): void {
  const idea = db.prepare('SELECT state FROM ideas WHERE id=?').get(ideaId) as { state: string } | undefined;
  if (idea && (idea.state === 'new' || idea.state === 'shaping')) {
    db.prepare('UPDATE ideas SET state=? WHERE id=?').run(state, ideaId);
    record(db, { actor: 'system', via: 'engine', table: 'ideas', rowId: ideaId, before: { state: idea.state }, after: { state } });
  }
  ob.add('plan');
}
