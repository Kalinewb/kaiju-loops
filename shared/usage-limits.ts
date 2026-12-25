// The owner's own upper limits on what the work may use, per week and per day. A provider that reports how much of its
// weekly limit is used is limited in percent of that week; one that never does, in dollars. A day has no figure of its own
// from any provider, so a percent day is measured in points of the week. Pure: no I/O.

export type LimitWindow = 'week' | 'day';
export type LimitUnit = 'pct' | 'usd';

/** Each limit is a number, or null for no limit. */
export interface UsageLimits { week_pct: number | null; day_pct: number | null; week_usd: number | null; day_usd: number | null }
/** The stored setting: the limits of every provider, and what differs for one of them, by its id. */
export interface UsageLimitSettings extends UsageLimits { providers: Record<string, Partial<UsageLimits>> }
/** What a window has used so far, and when it stops counting (epoch ms). */
export interface WindowUse { used: number; until: number }
/** What a provider has used, in the one unit it is judged by. A window with no figure holds nothing. */
export interface ProviderUse { unit: LimitUnit; week?: WindowUse; day?: WindowUse }
/** A limit that is reached: what was used, what is allowed, and until when work waits. */
export interface LimitWait { window: LimitWindow; unit: LimitUnit; used: number; limit: number; until: number }

const KEYS = ['week_pct', 'day_pct', 'week_usd', 'day_usd'] as const;

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {});
const isLimit = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The limits a provider's own entry names. A null lifts the general limit; anything unusable is left out, so the general one counts. */
function override(value: unknown): Partial<UsageLimits> {
  const given = record(value);
  return Object.fromEntries(KEYS.filter((k) => given[k] === null || isLimit(given[k])).map((k) => [k, given[k] as number | null]));
}

/** The setting from its parsed JSON. Whatever is missing or unusable means no limit. */
export function readLimitSettings(value: unknown): UsageLimitSettings {
  const given = record(value);
  const one = (k: (typeof KEYS)[number]) => (isLimit(given[k]) ? given[k] : null);
  return {
    week_pct: one('week_pct'), day_pct: one('day_pct'), week_usd: one('week_usd'), day_usd: one('day_usd'),
    providers: Object.fromEntries(Object.entries(record(given.providers)).map(([id, v]) => [id, override(v)])),
  };
}

/** Is any limit set at all, for every provider or for one? */
export const anyLimit = (s: UsageLimitSettings): boolean => [s, ...Object.values(s.providers)].some((x) => KEYS.some((k) => (x[k] ?? null) !== null));

/** The limits of one provider: the general ones, but for what its own entry names. */
export function limitsFor(s: UsageLimitSettings, providerId: string): UsageLimits {
  const { providers, ...general } = s;
  return { ...general, ...(Object.hasOwn(providers, providerId) ? providers[providerId] : {}) };
}

/**
 * The rule: under a limit work runs, at or over it work waits until that window stops counting. Of a week wait and a day
 * wait the later one counts. A window that is over holds nothing.
 */
export function usageWait(limits: UsageLimits, use: ProviderUse, now: number): LimitWait | undefined {
  let wait: LimitWait | undefined;
  for (const window of ['week', 'day'] as const) {
    const limit = limits[`${window}_${use.unit}`];
    const figure = use[window];
    if (limit === null || !figure || figure.until <= now) continue;
    // Figures are sums and differences of fractions, so a use that is exactly the limit must not miss it by a rounding.
    const used = Math.round(figure.used * 1e6) / 1e6;
    if (used >= limit && (!wait || figure.until > wait.until)) wait = { window, unit: use.unit, used, limit, until: figure.until };
  }
  return wait;
}
