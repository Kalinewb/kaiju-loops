// Holds: how long work must wait after a provider's usage limit or a failure of the machine, so that neither is retried
// every few seconds (docs/ARCHITECTURE.md section 5: a provider whose limit was hit waits until the limit resets).
// Nothing extra is stored: the reset time is read from the finished job's result.
import type { DatabaseSync } from 'node:sqlite';
import type { KeptStep, PhaseSpec } from '../../shared/flow.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';

/** How long a limit holds its provider when the provider did not say when it resets. */
export const LIMIT_FALLBACK_MS = 15 * 60_000;
/** How long a task rests after something on the machine failed. */
export const RETRY_AFTER_MS = 5 * 60_000;

/** Work that may not start before `until` (epoch ms), and the wait to show meanwhile. */
export interface Hold { until: number; phase: PhaseSpec }
/** Whose plan a piece of work runs on: the provider's kind (null is the machine's default) and, when the person tells it, which provider of that kind. */
export interface WorkProvider { id: string | null; kind: string | null }
/**
 * A hold on every build, review, lead, triage and split run of one provider (the limit belongs to the provider, not the
 * role). `provider` is the kind, null for the machine's default; `providerId` is null when the limited job does not tell
 * which provider of the kind it ran on, and then the hold is for all of them. A known OpenAI-compatible provider is named
 * in the wait.
 */
export interface ProviderHold extends Hold { provider: string | null; providerId: string | null }


/** A reset time that had already passed when the limit was hit says nothing, so it counts as none given. */
export function limitHold(endedAt: number, resetsAt: number | null, window: string | null, providerName?: string): Hold {
  const given = resetsAt !== null && resetsAt > endedAt;
  const params = { window: window ?? undefined, until: given ? timeOfDay(resetsAt) : undefined, ...(providerName === undefined ? {} : { provider: providerName }) };
  return { until: given ? resetsAt : endedAt + LIMIT_FALLBACK_MS, phase: { phase: 'waiting_limit', cause: { code: 'waiting_limit', params } } };
}

/** The wait after something on the machine failed: rest for RETRY_AFTER_MS from when it ended. `cause` is what stopped it, when known. */
export function retryHold(endedAt: number, cause?: string): Hold {
  const until = endedAt + RETRY_AFTER_MS;
  return { until, phase: { phase: 'waiting_start', cause: { code: 'waiting_retry', params: { until: timeOfDay(until), ...(cause ? { cause } : {}) } } } };
}

/** A job's stored result, or nothing when it is damaged: reading into that would throw. */
const readable = (column: string) => `CASE WHEN json_valid(${column}) THEN ${column} END`;
/** The cause of not running that a job's stored result names. */
const STORED_CAUSE = `json_extract(${readable('result')},'$.cause')`;

const later = <T extends Hold>(a: T | undefined, b: T | undefined): T | undefined => (a && b ? (b.until > a.until ? b : a) : a ?? b);

/** The provider a person works with: no id and no kind for nobody, or for a person with no provider of their own. */
export function personProvider(db: DatabaseSync, personId: string | null | undefined): WorkProvider {
  const p = db.prepare('SELECT v.id, v.kind FROM people p JOIN providers v ON v.id = p.provider_id WHERE p.id=?').get(personId ?? null) as { id: string; kind: string } | undefined;
  return { id: p?.id ?? null, kind: p?.kind ?? null };
}

/** The provider of work that names a kind and is for this person: theirs, when it is of that kind; else no particular one. */
export function providerOfWork(db: DatabaseSync, personId: string | null | undefined, kind: string | null): WorkProvider {
  const own = personProvider(db, personId);
  return { id: own.kind === kind ? own.id : null, kind };
}

/** What is kept about a job that hit a limit. `person_id` is the one its payload names, else the one of its attempt. */
interface LimitedJob { job_id: string | null; kind: string | null; person_id: string | null; provider_id: string | null }

/**
 * The provider a limited job really used, so that moving its person afterwards moves no limit: the one its payload names
 * (written when the job was handed out, or chosen for a start job), else that of its newest model run that has one, else
 * the person's provider today when it is of the job's kind. Null when none of these tells.
 */
function limitedProvider(db: DatabaseSync, job: LimitedJob): string | null {
  if (job.provider_id !== null) return job.provider_id;
  const run = db.prepare('SELECT provider_id FROM model_runs WHERE job_id=? AND provider_id IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1')
    .get(job.job_id) as { provider_id: string } | undefined;
  return run?.provider_id ?? providerOfWork(db, job.person_id, job.kind).id;
}

/**
 * The hold a limited job leaves on the provider it used. A known OpenAI-compatible provider is named: it has no "AI plan",
 * and there can be several of them.
 */
function limitedHold(db: DatabaseSync, kind: string | null, providerId: string | null, job: { ended_at: number; resets_at: number | null; window: string | null }): Hold {
  const named = kind === 'openai-compat' && providerId !== null
    ? db.prepare('SELECT name FROM providers WHERE id=?').get(providerId) as { name: string } | undefined : undefined;
  return limitHold(job.ended_at, job.resets_at, job.window, named?.name);
}

/** An ended job that hit a limit, with what its result says about it. */
export interface EndedLimitedJob extends LimitedJob { ended_at: number; resets_at: number | null; window: string | null }

/** The hold a limited job leaves, and the provider it is on (limitedProvider). It may be over already. */
export function limitedJobHold(db: DatabaseSync, job: EndedLimitedJob): ProviderHold {
  const providerId = limitedProvider(db, job);
  return { provider: job.kind, providerId, ...limitedHold(db, job.kind, providerId, job) };
}

/**
 * The providers this machine may not use at `now`: for each, the limit that lifts last. A command-line provider is signed
 * in on each machine, so only this machine's limits count. An OpenAI-compatible provider has one address and key for the
 * whole installation, so a limit hit on another machine, or on one that is gone, counts too when it is known which
 * provider was used.
 */
export function providerHolds(db: DatabaseSync, machineId: string, now: number): ProviderHold[] {
  const rows = db.prepare(`SELECT j.id AS job_id, json_extract(j.payload,'$.role.provider_kind') AS kind, COALESCE(json_extract(j.payload,'$.person_id'), a.person_id) AS person_id,
      json_extract(j.payload,'$.provider_id') AS provider_id, j.machine_id, j.ended_at, json_extract(j.result,'$.limit.resets_at') AS resets_at, json_extract(j.result,'$.limit.window') AS window
    FROM jobs j LEFT JOIN attempts a ON a.id = j.attempt_id
    WHERE j.state='done' AND (j.machine_id=? OR json_extract(j.payload,'$.role.provider_kind')='openai-compat') AND j.kind IN ('build','review','role')
      AND json_extract(j.result,'$.outcome')='limit' ORDER BY j.ended_at, j.id`)
    .all(machineId) as unknown as (EndedLimitedJob & { machine_id: string | null })[];
  const holds = new Map<string, ProviderHold>();
  for (const r of rows) {
    if (limitHold(r.ended_at, r.resets_at, r.window).until <= now) continue;
    const limit = limitedJobHold(db, r);
    // With no known provider there is nothing to say the limit reaches past the machine that hit it.
    if (limit.providerId === null && r.machine_id !== machineId) continue;
    const key = JSON.stringify([limit.provider, limit.providerId]);
    holds.set(key, later(holds.get(key), limit)!);
  }
  return [...holds.values()];
}

/**
 * The longest hold on work of this provider. When the hold and the work both name a provider, it must be the same one;
 * when either names none, the same kind is enough.
 */
export function providerHold(holds: ProviderHold[], work: WorkProvider): Hold | undefined {
  return holds
    .filter((h) => (h.providerId !== null && work.id !== null ? h.providerId === work.id : h.provider === work.kind))
    .reduce<Hold | undefined>(later, undefined);
}

/** The wait before one step of a built change runs again: the same rest, and the card says that the change is kept. */
export function keptHold(endedAt: number, step: KeptStep, cause?: string): Hold {
  const until = endedAt + RETRY_AFTER_MS;
  return { until, phase: { phase: 'waiting_start', cause: { code: 'waiting_retry_kept', params: { step, until: timeOfDay(until), ...(cause ? { cause } : {}) } } } };
}

/**
 * An ended run of the tests, the review or the merge that did not finish: the job failed or was lost, or its answer decided
 * nothing (a limit is no failure). A run the closing runner cut off is not one.
 */
const UNFINISHED_STEP = `state IN ('done','failed','lost') AND coalesce(json_extract(${readable('result')},'$.stopped'),0)=0 AND CASE kind
  WHEN 'checks' THEN coalesce(json_extract(${readable('result')},'$.outcome'),'') NOT IN ('passed','failed','blocked')
  WHEN 'review' THEN coalesce(json_extract(${readable('result')},'$.outcome'),'') NOT IN ('ok','limit')
  WHEN 'merge' THEN coalesce(json_extract(${readable('result')},'$.outcome'),'') NOT IN ('merged','conflict')
  ELSE 0 END`;

/** How many runs of this attempt's three steps did not finish. */
export function stepRunsFailed(db: DatabaseSync, attemptId: string): number {
  return (db.prepare(`SELECT count(*) AS n FROM jobs WHERE attempt_id=? AND ${UNFINISHED_STEP}`).get(attemptId) as { n: number }).n;
}

/** The rest before an attempt's `step` runs again after a run that did not finish; undefined when none has, or the rest is over. */
export function stepRetryHold(db: DatabaseSync, attemptId: string, now: number, step: KeptStep): Hold | undefined {
  // The newest run alone says why: one that was lost, or failed without a result, has no cause, whatever an older one had.
  const last = db.prepare(`SELECT ended_at AS at, ${STORED_CAUSE} AS cause FROM jobs WHERE attempt_id=? AND ${UNFINISHED_STEP} ORDER BY ended_at DESC, rowid DESC LIMIT 1`)
    .get(attemptId) as { at: number; cause: string | null } | undefined;
  const hold = last && keptHold(last.at, step, last.cause ?? undefined);
  return hold && hold.until > now ? hold : undefined;
}

/**
 * The hold the task's own latest attempt left behind, when the next build is on the provider `builderId`. A limit does not
 * follow the task to another provider: it is dropped when the provider it was hit on and the next builder's are both known
 * and differ. The rest after a failure of the machine holds whoever is next. (A limit on a review ends no attempt: the
 * queued review waits for its own provider, in claim.ts.)
 */
function attemptHold(db: DatabaseSync, taskId: string, builderId: string | null): Hold | undefined {
  const a = db.prepare(`SELECT a.id AS attempt_id, a.outcome, a.ended_at, j.id AS job_id, json_extract(j.payload,'$.role.provider_kind') AS kind, COALESCE(json_extract(j.payload,'$.person_id'), a.person_id) AS person_id,
      json_extract(j.payload,'$.provider_id') AS provider_id, json_extract(j.result,'$.limit.resets_at') AS resets_at, json_extract(j.result,'$.limit.window') AS window
    FROM attempts a LEFT JOIN jobs j ON j.task_id=a.task_id AND j.attempt_id=a.id AND json_extract(${readable('j.result')},'$.outcome')='limit'
    WHERE a.task_id=? ORDER BY a.n DESC, j.ended_at DESC LIMIT 1`).get(taskId) as (LimitedJob & { attempt_id: string; outcome: string | null; ended_at: number | null; resets_at: number | null; window: string | null }) | undefined;
  if (!a || a.ended_at === null) return undefined;
  if (a.outcome === 'env_failed') {
    const last = db.prepare(`SELECT ${STORED_CAUSE} AS cause FROM jobs WHERE task_id=? AND attempt_id=? AND ended_at IS NOT NULL ORDER BY ended_at DESC, rowid DESC LIMIT 1`)
      .get(taskId, a.attempt_id) as { cause: string | null } | undefined;
    return retryHold(a.ended_at, last?.cause ?? undefined);
  }
  if (a.outcome !== 'limit') return undefined;
  const usedId = limitedProvider(db, a);
  if (usedId !== null && builderId !== null && usedId !== builderId) return undefined;
  // The same text as providerHolds gives, so the task's wait does not change back and forth.
  return limitedHold(db, a.kind, usedId, { ended_at: a.ended_at, resets_at: a.resets_at, window: a.window });
}

/**
 * Why a ready task may not be claimed at `now`: the limit of the provider it would be built on, or what its own last
 * attempt left behind, whichever lasts longer.
 */
export function taskHold(db: DatabaseSync, task: { id: string; assignee_person_id: string | null }, providers: ProviderHold[], now: number): Hold | undefined {
  // The same provider the build job's payload will name.
  const next = personProvider(db, task.assignee_person_id);
  const limit = providers.length ? providerHold(providers, next) : undefined;
  const hold = later(limit, attemptHold(db, task.id, next.id));
  return hold && hold.until > now ? hold : undefined;
}

/** Does the task still show a hold? Asked once the hold is over, so that a wait never names a time that has passed. */
export function showsHold(db: DatabaseSync, taskId: string): boolean {
  return db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code IN ('waiting_limit','waiting_retry','waiting_retry_kept')").get(taskId) !== undefined;
}
