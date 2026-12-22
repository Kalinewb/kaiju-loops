// Holds: how long work must wait after a provider's usage limit or a failure of the machine, so that neither is retried
// every few seconds (docs/ARCHITECTURE.md section 5: a provider whose limit was hit waits until the limit resets).
// Nothing extra is stored: the reset time is read from the finished job's result.
import type { DatabaseSync } from 'node:sqlite';
import type { PhaseSpec } from '../../shared/flow.ts';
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
 * which provider of the kind it ran on, and then the hold is for all of them.
 */
export interface ProviderHold extends Hold { provider: string | null; providerId: string | null }


/** A reset time that had already passed when the limit was hit says nothing, so it counts as none given. */
export function limitHold(endedAt: number, resetsAt: number | null, window: string | null): Hold {
  const given = resetsAt !== null && resetsAt > endedAt;
  const params = { window: window ?? undefined, until: given ? timeOfDay(resetsAt) : undefined };
  return { until: given ? resetsAt : endedAt + LIMIT_FALLBACK_MS, phase: { phase: 'waiting_limit', cause: { code: 'waiting_limit', params } } };
}

/** The wait after something on the machine failed: rest for RETRY_AFTER_MS from when it ended. */
export function retryHold(endedAt: number): Hold {
  const until = endedAt + RETRY_AFTER_MS;
  return { until, phase: { phase: 'waiting_start', cause: { code: 'waiting_retry', params: { until: timeOfDay(until) } } } };
}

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

/**
 * The providers this machine may not use at `now`: for each, the limit that lifts last. The provider of a limited job is
 * the one its payload names (a start job, which has no person), else that of the person it was for: the one its payload
 * names, else the one of its attempt.
 */
export function providerHolds(db: DatabaseSync, machineId: string, now: number): ProviderHold[] {
  const rows = db.prepare(`SELECT json_extract(j.payload,'$.role.provider_kind') AS provider, COALESCE(json_extract(j.payload,'$.person_id'), a.person_id) AS person_id,
      json_extract(j.payload,'$.provider_id') AS provider_id, j.ended_at, json_extract(j.result,'$.limit.resets_at') AS resets_at, json_extract(j.result,'$.limit.window') AS window
    FROM jobs j LEFT JOIN attempts a ON a.id = j.attempt_id
    WHERE j.state='done' AND j.machine_id=? AND j.kind IN ('build','review','role') AND json_extract(j.result,'$.outcome')='limit' ORDER BY j.ended_at, j.id`)
    .all(machineId) as { provider: string | null; person_id: string | null; provider_id: string | null; ended_at: number; resets_at: number | null; window: string | null }[];
  const holds = new Map<string, ProviderHold>();
  for (const r of rows) {
    const limit = limitHold(r.ended_at, r.resets_at, r.window);
    if (limit.until <= now) continue;
    const providerId = r.provider_id ?? providerOfWork(db, r.person_id, r.provider).id;
    const key = JSON.stringify([r.provider, providerId]);
    holds.set(key, later(holds.get(key), { provider: r.provider, providerId, ...limit })!);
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

/** The hold the task's own latest attempt left behind, whichever provider or machine it would use next. */
function attemptHold(db: DatabaseSync, taskId: string): Hold | undefined {
  const a = db.prepare(`SELECT a.outcome, a.ended_at, json_extract(j.result,'$.limit.resets_at') AS resets_at, json_extract(j.result,'$.limit.window') AS window
    FROM attempts a LEFT JOIN jobs j ON j.task_id=a.task_id AND j.attempt_id=a.id AND json_extract(j.result,'$.outcome')='limit'
    WHERE a.task_id=? ORDER BY a.n DESC LIMIT 1`).get(taskId) as { outcome: string | null; ended_at: number | null; resets_at: number | null; window: string | null } | undefined;
  if (!a || a.ended_at === null) return undefined;
  if (a.outcome === 'limit') return limitHold(a.ended_at, a.resets_at, a.window);
  if (a.outcome !== 'env_failed') return undefined;
  return retryHold(a.ended_at);
}

/** Why a ready task may not be claimed at `now`: its own last attempt, or its provider's limit, whichever lasts longer. */
export function taskHold(db: DatabaseSync, task: { id: string; assignee_person_id: string | null }, providers: ProviderHold[], now: number): Hold | undefined {
  // The same provider the build job's payload will name.
  const limit = providers.length ? providerHold(providers, personProvider(db, task.assignee_person_id)) : undefined;
  const hold = later(limit, attemptHold(db, task.id));
  return hold && hold.until > now ? hold : undefined;
}

/** Does the task still show a hold? Asked once the hold is over, so that a wait never names a time that has passed. */
export function showsHold(db: DatabaseSync, taskId: string): boolean {
  return db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code IN ('waiting_limit','waiting_retry')").get(taskId) !== undefined;
}
