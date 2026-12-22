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
/** A hold on every build, review and triage run of one provider (the limit belongs to the provider, not the role). null is the machine's default provider. */
export interface ProviderHold extends Hold { provider: string | null }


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

/** The providers this machine may not use at `now`: for each, the limit that lifts last. */
export function providerHolds(db: DatabaseSync, machineId: string, now: number): ProviderHold[] {
  const rows = db.prepare(`SELECT json_extract(payload,'$.role.provider_kind') AS provider, ended_at, json_extract(result,'$.limit.resets_at') AS resets_at, json_extract(result,'$.limit.window') AS window
    FROM jobs WHERE state='done' AND machine_id=? AND kind IN ('build','review','role') AND json_extract(result,'$.outcome')='limit' ORDER BY ended_at, id`)
    .all(machineId) as { provider: string | null; ended_at: number; resets_at: number | null; window: string | null }[];
  const holds = new Map<string | null, ProviderHold>();
  for (const r of rows) {
    const hold = { provider: r.provider, ...limitHold(r.ended_at, r.resets_at, r.window) };
    if (hold.until > now) holds.set(r.provider, later(holds.get(r.provider), hold)!);
  }
  return [...holds.values()];
}

/** Until when (epoch ms) this provider is held on this machine, or undefined when it may be used. */
export function providerHeldUntil(db: DatabaseSync, machineId: string, provider: string | null, now: number): number | undefined {
  return providerHolds(db, machineId, now).find((h) => h.provider === provider)?.until;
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
  let limit: Hold | undefined;
  if (providers.length) {
    // The same provider the build job's payload will name.
    const person = db.prepare('SELECT v.kind FROM people p JOIN providers v ON v.id = p.provider_id WHERE p.id=?').get(task.assignee_person_id) as { kind: string } | undefined;
    limit = providers.find((h) => h.provider === (person?.kind ?? null));
  }
  const hold = later(limit, attemptHold(db, task.id));
  return hold && hold.until > now ? hold : undefined;
}

/** Does the task still show a hold? Asked once the hold is over, so that a wait never names a time that has passed. */
export function showsHold(db: DatabaseSync, taskId: string): boolean {
  return db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code IN ('waiting_limit','waiting_retry')").get(taskId) !== undefined;
}
