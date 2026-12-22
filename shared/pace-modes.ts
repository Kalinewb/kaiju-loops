// The four pace modes as one pure rule. The codes are internal; the names a person reads still need wording.
//   five_hour  "Steady": use each 5-hour limit fully, spread across the window, and ignore the weekly limit.
//   week       "Make the week last": spread evenly so the weekly limit is used up right when it resets.
//   half       "Leave room for me": half of every 5-hour limit is the owner's.
//   full       "Full speed": no pacing line; wait only when a provider limit is hit.
// The line itself is decidePace's (shared/pace.ts); this file only chooses the window and the share. Pure: no I/O.

import { decidePace, type PaceDecision } from './pace.ts';

export const PACE_MODES = ['five_hour', 'week', 'half', 'full'] as const;
export type PaceMode = (typeof PACE_MODES)[number];

export interface Window {
  /** Epoch ms. */
  startsAt: number;
  /** Epoch ms. */
  resetsAt: number;
  /** Percent of this window's limit used, from the latest sample. */
  usedPct?: number;
}

export interface PaceModeInput {
  mode: PaceMode;
  /** Epoch ms. */
  now: number;
  week?: Window;
  fiveHour?: Window;
  /** The provider said a limit was hit and lifts at this time (epoch ms). */
  limitHitUntil?: number;
  /** The percent of the mode's line this loop may use: under 100 while the rest is kept for another loop. 'full' has no line. */
  linePct?: number;
}

export type PaceModeDecision = PaceDecision & { window?: 'week' | 'five_hour' };

/** A window with a figure that still applies. An ended window or one without a figure is unknown and holds nothing. */
function known(w: Window | undefined, now: number): w is Window & { usedPct: number } {
  return w !== undefined && w.usedPct !== undefined && now < w.resetsAt;
}

export function decidePaceMode(input: PaceModeInput): PaceModeDecision {
  const { mode, now, week, fiveHour, limitHitUntil, linePct = 100 } = input;
  const full = mode === 'full';
  // The window this mode paces by, and the share of it that is the loop's.
  const pacing = mode === 'week' ? { name: 'week' as const, w: week } : { name: 'five_hour' as const, w: fiveHour };
  const sharePct = (mode === 'half' ? 50 : 100) * linePct / 100;

  let base: PaceModeDecision = {
    run: true, used: null, allowed: null,
    engineers: full ? 'max' : 'normal', hardTier: full ? 'strong' : 'standard',
  };
  if (!full && known(pacing.w, now)) {
    base = {
      ...decidePace({
        goal: 'steady', weekSharePct: sharePct, now,
        week: { startsAt: pacing.w.startsAt, resetsAt: pacing.w.resetsAt }, usedPct: pacing.w.usedPct,
      }),
      window: pacing.name,
    };
  }

  // (a) and (c): a limit that is hit, or a window that is used up, waits in every mode.
  const waits: { until: number; window?: 'week' | 'five_hour' }[] = [];
  if (limitHitUntil !== undefined && limitHitUntil > now) return limitWait(base, limitHitUntil);
  if (known(week, now) && week.usedPct >= 100) waits.push({ until: week.resetsAt, window: 'week' });
  if (known(fiveHour, now) && fiveHour.usedPct >= 100) waits.push({ until: fiveHour.resetsAt, window: 'five_hour' });
  if (waits.length > 0) {
    const last = waits.reduce((a, b) => (b.until > a.until ? b : a));
    return limitWait(base, last.until, last.window);
  }

  return base;
}

function limitWait(base: PaceModeDecision, until: number, window?: 'week' | 'five_hour'): PaceModeDecision {
  const { cause: _cause, until: _until, window: _window, ...rest } = base;
  return {
    ...rest,
    run: false,
    cause: {
      code: 'waiting_limit',
      params: {
        ...(rest.used !== null && { used: Math.round(rest.used) }),
        ...(rest.allowed !== null && { share: Math.round(rest.allowed) }),
        next: until,
      },
    },
    until,
    ...(window && { window }),
  };
}
