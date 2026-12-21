// Triage runs (docs/ARCHITECTURE.md sections 4 and 5): a task in triage is given to the product manager as a role job, and
// the answer shapes it (roles/pm.ts decides what an answer may change). This file makes and finishes those jobs.
//
// Nothing here is stored beyond the jobs and phases that already exist, so what to do next is read from them:
//  - at most one triage job is open for a project;
//  - a refused or unusable answer writes only an open waiting phase with its cause, and after TRIAGE_MAX_REFUSED of them in
//    a row no job is made for the task until the task is changed (its `updated_at` moves);
//  - a usage limit or a failure of the machine is not refused, and the next try waits (the reset time, or 5 minutes); but
//    after ENV_FAILED_CAP failures of the machine in a row no job is made for the task until it is changed either.
import type { DatabaseSync } from 'node:sqlite';
import { ENV_FAILED_CAP } from '../../shared/flow.ts';
import type { PhaseSpec } from '../../shared/flow.ts';
import type { RoleInfo, RoleJobResult, RolePayload, Tier, Effort } from '../../shared/runner-api.ts';
import { record } from '../changes.ts';
import { getTask, setPhase } from './apply.ts';
import type { TaskRow } from './apply.ts';
import type { EngineContext, Outbox } from './context.ts';
import { RETRY_AFTER_MS } from './hold.ts';
import type { Hold } from './hold.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { jobPriority } from './payload.ts';
import { PM_SCHEMA, buildTriagePrompt, applyTriage, triageWords } from './roles/pm.ts';
import type { TriageText } from './roles/pm.ts';

/** After this many refused or unusable answers in a row a task gets no more triage jobs until it is changed. */
export const TRIAGE_MAX_REFUSED = 3;
/** The most one triage run may take and cost. */
export const PM_MAX_SECONDS = 10 * 60;
export const PM_MAX_USD = 2;

/** The jobs of the product manager's triage. */
const TRIAGE_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='pm'";

interface PmPerson { id: string | null; role: RoleInfo }

/**
 * Who does the triage of a project and with what: its person made from the "pm" template, a working one first. A project
 * without one has no provider named, so the machine's own default is used.
 */
export function pmPerson(db: DatabaseSync, projectId: string): PmPerson {
  const p = db.prepare(`SELECT p.id, p.model_id, p.model_tier, p.effort, v.kind, v.models FROM people p LEFT JOIN providers v ON v.id = p.provider_id
    WHERE p.project_id=? AND p.template='pm' ORDER BY p.working DESC, p.sort, p.id LIMIT 1`).get(projectId) as
    { id: string; model_id: string | null; model_tier: Tier; effort: Effort; kind: string | null; models: string | null } | undefined;
  if (!p) return { id: null, role: { provider_kind: null, model: null, tier: 'standard', effort: 'medium' } };
  const listed = p.models ? (JSON.parse(p.models) as { id: string; tier: Tier }[]).find((m) => m.tier === p.model_tier)?.id : undefined;
  return { id: p.id, role: { provider_kind: p.kind, model: p.model_id ?? listed ?? null, tier: p.model_tier, effort: p.effort } };
}

/** How many triage jobs of the project are open (queued, or leased to a machine). */
export function openTriageJobs(db: DatabaseSync, projectId: string): number {
  return (db.prepare(`SELECT count(*) AS n FROM jobs WHERE project_id=? AND ${TRIAGE_JOBS} AND state IN ('queued','leased')`).get(projectId) as { n: number }).n;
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
    const result = r.result ? JSON.parse(r.result) as { outcome?: string; refused?: unknown } : {};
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
  const rows = db.prepare(`SELECT state, result FROM jobs WHERE task_id=? AND ${TRIAGE_JOBS} AND state IN ('done','failed')
    AND created_at >= (SELECT updated_at FROM tasks WHERE id=?) ORDER BY created_at DESC, rowid DESC`).all(taskId, taskId) as { state: string; result: string | null }[];
  let n = 0;
  for (const r of rows) {
    if (r.state === 'failed') { n++; continue; }
    const outcome = r.result ? (JSON.parse(r.result) as { outcome?: string }).outcome : undefined;
    if (outcome === 'env_failed') n++;
    else if (outcome !== 'limit') break;
  }
  return n;
}

/** The time of day, written as hold.ts writes it, so the same wait is not recorded twice. */
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/**
 * Until when new triage work waits, and what to show meanwhile. A usage limit holds the whole project (its product manager
 * has one provider) until the reset time, or for 5 minutes when none was given. A failure of the machine holds the task
 * that was running for 5 minutes. A lost lease holds nothing.
 */
export function triageHold(db: DatabaseSync, task: { id: string; project_id: string }, now: number): Hold | undefined {
  let hold: Hold | undefined;
  const later = (h: Hold) => { if (h.until > now && (!hold || h.until > hold.until)) hold = h; };
  const limits = db.prepare(`SELECT ended_at, json_extract(result,'$.limit.resets_at') AS resets_at, json_extract(result,'$.limit.window') AS window FROM jobs
    WHERE project_id=? AND ${TRIAGE_JOBS} AND state='done' AND json_extract(result,'$.outcome')='limit' ORDER BY ended_at DESC, rowid DESC LIMIT 5`)
    .all(task.project_id) as { ended_at: number; resets_at: number | null; window: string | null }[];
  for (const l of limits) {
    const given = l.resets_at !== null && l.resets_at > l.ended_at;
    later({ until: given ? l.resets_at! : l.ended_at + RETRY_AFTER_MS, phase: { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: { window: l.window ?? undefined, until: given ? clock(l.resets_at!) : undefined } } } });
  }
  const last = db.prepare(`SELECT state, ended_at, json_extract(result,'$.outcome') AS outcome FROM jobs WHERE task_id=? AND ${TRIAGE_JOBS}
    AND state IN ('done','failed','lost') ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(task.id) as { state: string; ended_at: number | null; outcome: string | null } | undefined;
  if (last && last.ended_at !== null && (last.state === 'failed' || (last.state === 'done' && last.outcome === 'env_failed'))) {
    const until = last.ended_at + RETRY_AFTER_MS;
    later({ until, phase: { phase: 'waiting_start', cause: { code: 'waiting_retry', params: { until: clock(until) } } } });
  }
  return hold;
}

/** The oldest task of the project in triage that may be given to the product manager now. */
export function nextTriageTask(db: DatabaseSync, projectId: string, now: number): TaskRow | undefined {
  const tasks = db.prepare("SELECT * FROM tasks WHERE project_id=? AND stage='triage' ORDER BY created_at, seq, id").all(projectId) as TaskRow[];
  return tasks.find((t) => refusedInRow(db, t.id) < TRIAGE_MAX_REFUSED && machineFailedInRow(db, t.id) < ENV_FAILED_CAP && !triageHold(db, t, now));
}

/**
 * Makes the triage job of a task and leases it to the machine at once. The wait the task showed (a limit, a refused answer)
 * ends with it. Returns null when the task is no longer in triage.
 */
export function startTriageJob(ctx: EngineContext, ob: Outbox, task: TaskRow, machineId: string): JobRow | null {
  const { db } = ctx;
  const prompt = buildTriagePrompt(db, task.id);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(task.project_id) as unknown as RolePayload['project'];
  const pm = pmPerson(db, task.project_id);
  const payload: RolePayload = {
    kind: 'role', role_name: 'pm', person_id: pm.id, project, task: { id: task.id, title: task.title },
    prompt, schema: PM_SCHEMA, role: pm.role, max_seconds: PM_MAX_SECONDS, max_usd: PM_MAX_USD,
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
    const hold = triageHold(db, task, now);
    if (hold && setPhase(db, task, hold.phase, now)) ob.add('tasks', key);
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
