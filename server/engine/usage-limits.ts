// What each AI provider has used of the owner's weekly and daily limits (shared/usage-limits.ts), and whether work of a
// provider must wait for one. The limits are the settings row 'usage_limits'. Days and weeks are the server's local ones;
// a percent week is the provider's own. Reads only. claim.ts (paceHold) turns the answer into the wait a person reads.
import type { DatabaseSync } from 'node:sqlite';
import { anyLimit, limitsFor, readLimitSettings, usageWait } from '../../shared/usage-limits.ts';
import type { LimitWait, ProviderUse, UsageLimitSettings } from '../../shared/usage-limits.ts';
import type { WorkProvider } from './hold.ts';

export const USAGE_LIMITS_KEY = 'usage_limits';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** The stored limits. A missing or damaged row means no limits. */
export function usageLimits(db: DatabaseSync): UsageLimitSettings {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(USAGE_LIMITS_KEY) as { value: string } | undefined;
  let value: unknown;
  try { value = row && JSON.parse(row.value); } catch { value = undefined; }
  return readLimitSettings(value);
}

/** Local midnight, `days` days from the day of `ms`. Made from the calendar, so a day of 23 or 25 hours is one day. */
function midnight(ms: number, days = 0): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
}

/**
 * The points of the provider's weekly limit used in its current week, and those used since local midnight: the newest
 * figure minus the newest one of the same week from before midnight. With none, a week that began today counts from
 * nothing, and any other from the first figure of today. Nothing is known of a week without a reset time, and a week that
 * has ended holds nothing.
 */
function percentUse(db: DatabaseSync, providerId: string, now: number): ProviderUse {
  const figures = `SELECT used_pct, resets_at, at FROM limit_samples WHERE provider_id=? AND "window"='week'`;
  type Figure = { used_pct: number; resets_at: number | null; at: number };
  const newest = db.prepare(`${figures} ORDER BY at DESC, rowid DESC LIMIT 1`).get(providerId) as Figure;
  let reset = newest.resets_at;
  if (reset === null) {
    // A report without a reset time belongs to the week last named, unless that week had ended by then.
    const named = db.prepare(`${figures} AND resets_at IS NOT NULL ORDER BY at DESC, rowid DESC LIMIT 1`).get(providerId) as Figure | undefined;
    reset = named && named.resets_at! > newest.at ? named.resets_at : null;
  }
  if (reset === null || reset <= now) return { unit: 'pct' };
  const today = midnight(now);
  const starts = reset - WEEK_MS;
  // Reset times of one week may differ by a little from report to report; those of two weeks differ by days.
  const sameWeek = 'AND (CASE WHEN resets_at IS NULL THEN at >= ? ELSE abs(resets_at - ?) < ? END)';
  let used = 0;
  if (newest.at >= today) {
    const before = db.prepare(`${figures} AND at < ? ${sameWeek} ORDER BY at DESC, rowid DESC LIMIT 1`).get(providerId, today, starts, reset, DAY_MS) as Figure | undefined;
    const base = before ? before.used_pct : starts >= today ? 0
      : (db.prepare(`${figures} AND at >= ? ${sameWeek} ORDER BY at, rowid LIMIT 1`).get(providerId, today, starts, reset, DAY_MS) as Figure).used_pct;
    used = Math.max(0, newest.used_pct - base);
  }
  return { unit: 'pct', week: { used: newest.used_pct, until: reset }, day: { used, until: Math.min(midnight(now, 1), reset) } };
}

/** The dollars the provider's runs cost in this week, which begins Monday at local midnight, and since midnight. */
function dollarUse(db: DatabaseSync, providerId: string, now: number): ProviderUse {
  const sinceMonday = (new Date(now).getDay() + 6) % 7;
  const spent = db.prepare(`SELECT coalesce(sum(cost_usd), 0) AS week, coalesce(sum(CASE WHEN coalesce(ended_at, started_at) >= ? THEN cost_usd END), 0) AS day
    FROM model_runs WHERE provider_id=? AND coalesce(ended_at, started_at) >= ?`).get(midnight(now), providerId, midnight(now, -sinceMonday)) as { week: number; day: number };
  return {
    unit: 'usd',
    week: { used: spent.week, until: midnight(now, 7 - sinceMonday) },
    day: { used: spent.day, until: midnight(now, 1) },
  };
}

/** What one provider has used: in percent once it has ever reported a weekly figure, else in dollars. */
export function providerUse(db: DatabaseSync, providerId: string, now: number): ProviderUse {
  const reports = db.prepare(`SELECT 1 FROM limit_samples WHERE provider_id=? AND "window"='week' LIMIT 1`).get(providerId) !== undefined;
  return reports ? percentUse(db, providerId, now) : dollarUse(db, providerId, now);
}

/**
 * The providers a piece of work may run on: the one it names, else every one of its kind, else every one. A sample
 * provider's figures are made up (sample-runs.ts), so it never counts.
 */
function providersOf(db: DatabaseSync, work: WorkProvider): string[] {
  const rows = work.id !== null
    ? db.prepare("SELECT id FROM providers WHERE id=? AND id NOT LIKE 'sample-%'").all(work.id)
    : db.prepare("SELECT id FROM providers WHERE (?1 IS NULL OR kind=?1) AND id NOT LIKE 'sample-%' ORDER BY id").all(work.kind);
  return (rows as { id: string }[]).map((r) => r.id);
}

/** The limit that work of this provider must wait for at `now`, the one that lasts longest; undefined when it may run. */
export function usageLimitWait(db: DatabaseSync, work: WorkProvider, now: number): LimitWait | undefined {
  const settings = usageLimits(db);
  if (!anyLimit(settings)) return undefined;
  return providersOf(db, work)
    .map((id) => usageWait(limitsFor(settings, id), providerUse(db, id, now), now))
    .reduce((a, b) => (a && b ? (b.until > a.until ? b : a) : a ?? b), undefined);
}
