// The stuck detector, as one pure rule. No I/O, no imports.
//
// "Stuck" here means a task that is not moving and will not move by itself:
//   - the same counted failure again and again (the attempts keep ending the same way), or
//   - hours spent in one working stage (building, tests, review, merging). Hours spent waiting for a usage limit are not
//     counted, and a task that waits for one now is not stuck for its hours: the limit ends by itself.
// A task in triage, held, merged or dropped is never stuck: a held task is already with the owner.
// If both signals match, the repeated failure wins, because it names what to fix.
//
// The limits are the owner's to change. They are stored per loop (loops.stuck_failures, loops.stuck_hours; NULL means
// the default) and read through `readStuckLimits`, which turns whatever was stored into safe limits, falling back to
// the defaults.

export const STUCK_STAGES = ['building', 'tests', 'review', 'merging'] as const;

export interface StuckLimits { sameFailures: number; stageHours: number }

export const DEFAULT_STUCK_LIMITS: StuckLimits = { sameFailures: 2, stageHours: 4 };

export const STUCK_LIMIT_RANGE = { sameFailures: [2, 10], stageHours: [1, 72] } as const;

const HOUR = 3_600_000;
const NEVER_STUCK = ['triage', 'held', 'merged', 'dropped'];

function pick(value: unknown, range: readonly [number, number], fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= range[0] && value <= range[1] ? value : fallback;
}

/** Stored limits to usable limits: a whole number inside its range is kept, anything else gives the default. Never throws. */
export function readStuckLimits(raw: unknown): StuckLimits {
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    sameFailures: pick(o.sameFailures, STUCK_LIMIT_RANGE.sameFailures, DEFAULT_STUCK_LIMITS.sameFailures),
    stageHours: pick(o.stageHours, STUCK_LIMIT_RANGE.stageHours, DEFAULT_STUCK_LIMITS.stageHours),
  };
}

export interface StuckAttempt { n: number; outcome: string | null; counted: boolean; failCode: string | null }
export interface StuckFacts {
  now: number; stage: string; stageSince: number; attempts: StuckAttempt[];
  /** Time in this stage spent waiting for a usage limit, and whether it waits for one now. Absent means none. */
  limitWait?: { ms: number; open: boolean };
}

export type StuckVerdict =
  | { stuck: false }
  | { stuck: true; code: 'stuck_same_failure'; params: { times: number; fail: string } }
  | { stuck: true; code: 'stuck_long_stage'; since: number; params: { stage: string; hours: number } };

export function detectStuck(facts: StuckFacts, limits: StuckLimits = DEFAULT_STUCK_LIMITS): StuckVerdict {
  if (NEVER_STUCK.includes(facts.stage)) return { stuck: false };

  // Same failure: only ended, counted attempts, newest first.
  const ended = facts.attempts.filter((a) => a.outcome !== null && a.counted).sort((a, b) => b.n - a.n);
  const newest = ended[0];
  if (newest && newest.failCode && newest.outcome !== 'merged') {
    let times = 0;
    for (const a of ended) {
      if (a.outcome === 'merged' || a.failCode !== newest.failCode) break;
      times++;
    }
    if (times >= limits.sameFailures) {
      return { stuck: true, code: 'stuck_same_failure', params: { times, fail: newest.failCode } };
    }
  }

  // Long stage.
  if ((STUCK_STAGES as readonly string[]).includes(facts.stage) && !facts.limitWait?.open) {
    const elapsed = facts.now - facts.stageSince - (facts.limitWait?.ms ?? 0);
    if (elapsed >= 0 && elapsed >= limits.stageHours * HOUR) {
      return { stuck: true, code: 'stuck_long_stage', since: facts.stageSince, params: { stage: facts.stage, hours: Math.floor(elapsed / HOUR) } };
    }
  }
  return { stuck: false };
}
