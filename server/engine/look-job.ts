// The people who work on a schedule look around when their time has come (docs/design/screens.md, "People"): auditors, testers
// and the feature designer of a running loop are given a look job, and the answer becomes tasks or ideas (roles/findings.ts).
// Like the lead's job (lead-job.ts) it has no task. The static import of roles/findings.ts also makes Undo of what they added
// known from the moment the server starts.
//
// Nothing here is stored beyond the jobs that already exist, so what to do next is read from them. The wait of a schedule is
// counted from the person's newest look job, whatever became of it. What they "last looked" at is their newest job that
// brought an answer: a limit, a failure of the machine, a failed job and a lost lease looked at nothing, so what was merged
// before them is still to be looked at. A person who looks on changes or after some merges is therefore asked again after
// such a run, without waiting for another merge: after 30 minutes, or after a day when run after run failed.
import type { DatabaseSync } from 'node:sqlite';
import { ENV_FAILED_CAP } from '../../shared/flow.ts';
import type { Runs } from '../../shared/presets.ts';
import type { Effort, LookPayload, RoleInfo, RoleJobResult, Tier } from '../../shared/runner-api.ts';
import { scheduleDue } from '../../shared/schedule.ts';
import type { EngineContext, Outbox } from './context.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { openJobs } from './machine-failed.ts';
import { modelFor } from './payload.ts';
import { FINDINGS_SCHEMA, applyFindings, buildFindingsPrompt } from './roles/findings.ts';
import { PM_TEMPLATES } from './roles/split.ts';
import { readSampleMarker } from './sample-projects.ts';
import { scheduleFacts } from './schedule-facts.ts';
import { storedList } from './stored-list.ts';

/** The most one look-around may take and cost. */
export const LOOK_MAX_SECONDS = 10 * 60;
export const LOOK_MAX_USD = 2;
/** How long an answer that made nothing stands, when nothing is merged. */
const ASK_AGAIN_MS = 24 * 60 * 60_000;
/** How long after a run that brought no answer the person is asked again, when nothing new is merged. */
const RETRY_MS = 30 * 60_000;
/** The same wait after ENV_FAILED_CAP such runs in a row. */
const CAPPED_RETRY_MS = 24 * 60 * 60_000;
/** The most changed paths a job names, the newest merge first. */
const MAX_FILES = 500;
/** A look job belongs to no task, so it has no task's priority. */
const LOOK_JOB_PRIORITY = 0;
/** These jobs have their own way to get work, whatever their schedule says. */
const NOT_SCHEDULED: readonly string[] = ['engineer', 'reviewer', 'lead', ...PM_TEMPLATES];

/** The look-around jobs. */
export const LOOK_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='look'";
/** A look job that ended with an answer, usable or not. */
const ANSWERED = "state='done' AND coalesce(json_extract(result,'$.outcome'),'') NOT IN ('limit','env_failed')";

/** How many look jobs of the project are open (queued, or leased to a machine). */
export function openLookJobs(db: DatabaseSync, projectId: string): number {
  return openJobs(db, projectId, LOOK_JOBS);
}

/** A person who may be due, with what they work with. */
export interface Looker { id: string; role: RoleInfo }

interface PersonRow {
  id: string; runs: Runs; runs_arg: number | null; model_id: string | null; model_tier: Tier; effort: Effort; kind: string | null; models: string | null;
}

/** One person's newest look job that fits `where`. `found` is how many tasks or ideas its answer made. */
function lastLook(db: DatabaseSync, projectId: string, personId: string, where = '1') {
  return db.prepare(`SELECT created_at, state IN ('queued','leased') AS open, (${ANSWERED}) AS answered, json_extract(result,'$.found') AS found FROM jobs
    WHERE project_id=? AND ${LOOK_JOBS} AND json_extract(payload,'$.person_id')=? AND ${where} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(projectId, personId) as { created_at: number; open: number; answered: number; found: unknown } | undefined;
}

/**
 * Did the person's last ENV_FAILED_CAP runs all end without an answer? A usage limit neither counts nor ends the row: the
 * provider's own hold already covers it.
 */
function failedRunAfterRun(db: DatabaseSync, projectId: string, personId: string): boolean {
  const rows = db.prepare(`SELECT (${ANSWERED}) AS answered FROM jobs
    WHERE project_id=? AND ${LOOK_JOBS} AND json_extract(payload,'$.person_id')=? AND state IN ('done','failed','lost')
      AND coalesce(json_extract(result,'$.outcome'),'')<>'limit' ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(projectId, personId, ENV_FAILED_CAP) as { answered: number }[];
  return rows.length === ENV_FAILED_CAP && rows.every((r) => !r.answered);
}

/**
 * The newest run ended without an answer, so nobody looked at what it was made for. Is the schedule still due, counted from
 * the last answer (from the beginning when there is none), and has the wait after the newest run passed?
 */
function askAfterNoAnswer(db: DatabaseSync, projectId: string, p: PersonRow, now: number): boolean {
  const last = lastLook(db, projectId, p.id);
  if (!last || last.open || last.answered) return false;
  if (now - last.created_at < (failedRunAfterRun(db, projectId, p.id) ? CAPPED_RETRY_MS : RETRY_MS)) return false;
  const looked = lastLook(db, projectId, p.id, ANSWERED);
  return scheduleDue(p, scheduleFacts(db, projectId, now, looked?.created_at ?? null));
}

const mergedSince = (db: DatabaseSync, projectId: string, at: number): boolean =>
  db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND merged_at > ? LIMIT 1').get(projectId, at) !== undefined;

/**
 * Is it this person's time? `codes` says whether anyone working in the project may change code. When nobody may, the loop
 * merges nothing, so a person who runs on a change or after some merges runs daily. When somebody may, a daily run waits for
 * something merged since the person last looked. After an answer that made nothing, they are left alone until something is
 * merged or a day has passed. When somebody may code, a person who runs on a change or after some merges, and is not due
 * since their newest run, is judged once more from their last answer if that run brought none (askAfterNoAnswer).
 */
function isDue(db: DatabaseSync, projectId: string, p: PersonRow, codes: boolean, now: number): boolean {
  const last = lastLook(db, projectId, p.id);
  const onMerges = p.runs === 'every_change' || p.runs === 'every_n_merges';
  const runs: Runs = !codes && onMerges ? 'daily' : p.runs;
  if (!scheduleDue({ runs, runs_arg: p.runs_arg }, scheduleFacts(db, projectId, now, last?.created_at ?? null))) {
    return codes && onMerges && askAfterNoAnswer(db, projectId, p, now);
  }
  if (!last) return true;
  const madeNothing = last.answered === 1 && !(typeof last.found === 'number' && last.found > 0);
  if (madeNothing && now - last.created_at < ASK_AGAIN_MS && !mergedSince(db, projectId, last.created_at)) return false;
  if (codes && p.runs === 'daily') {
    const looked = lastLook(db, projectId, p.id, ANSWERED);
    if (looked && !mergedSince(db, projectId, looked.created_at)) return false;
  }
  return true;
}

/**
 * The people of a project who are due to look around, the one who has waited longest first. Working people only, who may read
 * or add tasks; never the engineers, the reviewer, the lead or the product manager, and nobody of a sample project.
 */
export function dueLookers(db: DatabaseSync, projectId: string, now: number): Looker[] {
  if (readSampleMarker(db)?.projects.includes(projectId)) return [];
  const people = db.prepare(`SELECT p.id, p.runs, p.runs_arg, p.model_id, p.model_tier, p.effort, v.kind, v.models
    FROM people p LEFT JOIN providers v ON v.id = p.provider_id
    WHERE p.project_id=? AND p.working=1 AND p.may IN ('read','tasks') AND p.template NOT IN (${NOT_SCHEDULED.map(() => '?').join(',')})
    ORDER BY (SELECT max(created_at) FROM jobs WHERE project_id=p.project_id AND ${LOOK_JOBS} AND json_extract(payload,'$.person_id')=p.id), p.sort, p.id`)
    .all(projectId, ...NOT_SCHEDULED) as unknown as PersonRow[];
  if (!people.length) return [];
  const codes = db.prepare("SELECT 1 FROM people WHERE project_id=? AND working=1 AND may='code' LIMIT 1").get(projectId) !== undefined;
  return people.filter((p) => isDue(db, projectId, p, codes, now)).map((p) => ({
    id: p.id,
    role: { provider_kind: p.kind, model: p.model_id ?? modelFor(p.kind, p.models, p.model_tier) ?? null, tier: p.model_tier, effort: p.effort },
  }));
}

/** The paths of what was merged after `since`, the newest merge first. None for a person who never looked: there is no "since". */
function filesMergedSince(db: DatabaseSync, projectId: string, since: number): string[] {
  if (since === 0) return [];
  const rows = db.prepare(`SELECT a.files_changed FROM tasks t JOIN attempts a ON a.task_id = t.id AND a.outcome='merged'
    WHERE t.project_id=? AND t.merged_at > ? ORDER BY t.merged_at DESC, t.seq DESC, a.n DESC`).all(projectId, since) as { files_changed: string }[];
  return [...new Set(rows.flatMap((r) => storedList(r.files_changed)))].slice(0, MAX_FILES);
}

/** Makes the look job of one person and leases it to the machine at once. Returns null when the person is gone. */
export function startLookJob(ctx: EngineContext, projectId: string, person: Looker, machineId: string): JobRow | null {
  const { db } = ctx;
  const since = lastLook(db, projectId, person.id, ANSWERED)?.created_at ?? 0;
  const prompt = buildFindingsPrompt(db, person.id, since);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(projectId) as unknown as LookPayload['project'];
  const instructions = personInstructions(db, person.id);
  const payload: LookPayload = {
    kind: 'role', role_name: 'look', person_id: person.id, project, prompt, schema: FINDINGS_SCHEMA, role: person.role, max_seconds: LOOK_MAX_SECONDS, max_usd: LOOK_MAX_USD,
    files: filesMergedSince(db, projectId, since),
    ...(instructions ? { instructions } : {}),
  };
  const now = ctx.now();
  const id = createJob(db, { kind: 'role', projectId, machineId, priority: LOOK_JOB_PRIORITY, payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  return getJob(db, id)!;
}

/** The person a stored payload names, or undefined for anything else, so that a damaged row never throws. */
function personOf(payload: string): string | undefined {
  try {
    const id = (JSON.parse(payload) as { person_id?: unknown } | null)?.person_id;
    return typeof id === 'string' ? id : undefined;
  } catch { return undefined; }
}

type Done = { result: RoleJobResult } | { error: string };

/**
 * A look job ended. A good answer is applied (roles/findings.ts makes the tasks or ideas, or refuses it), and how many came of
 * it is kept in the job's result; a run that gave no usable answer made none. A limit, a failure of the machine or a failed job
 * writes nothing. Call inside the transaction that ended the job.
 */
export function finishLook(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  if (!('result' in done)) return;
  const { result } = done;
  if (result.outcome !== 'ok' && result.outcome !== 'error') return;
  let found = 0;
  const personId = personOf(job.payload);
  if (result.outcome === 'ok' && personId !== undefined) {
    // The screens are told through the outbox of the whole finish, so only after it has committed.
    const applied = applyFindings(ctx.db, personId, result.answer, { now: ctx.now(), publish: (m) => ob.add(m.topic, m.project) });
    if (applied.ok) found = applied.ids.length;
  }
  ctx.db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ ...result, found }), job.id);
}
