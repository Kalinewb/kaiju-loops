// How many engineers may work now: one more every few minutes after the start, so the plan's limits are not hit at once.
// Pure: no I/O. The caller passes the clock and the stored start time.

/** Minutes between one more engineer being allowed. */
export const RAMP_STEP_MIN = 10;

export interface RampInput { max: number; since: number | null; now: number; full: boolean; stepMin?: number }
export interface RampDecision {
  allowed: number;
  /** When one more engineer is allowed; absent once all are. */
  nextAt?: number;
  reason: { code: 'ramp_growing' | 'ramp_full'; params: { allowed: number; max: number; step: number } };
}

export function rampEngineers(input: RampInput): RampDecision {
  const { max, now, full } = input;
  const step = input.stepMin !== undefined && input.stepMin > 0 ? input.stepMin : RAMP_STEP_MIN;
  if (max <= 0) return { allowed: 0, reason: { code: 'ramp_full', params: { allowed: 0, max, step } } };
  if (full) return { allowed: max, reason: { code: 'ramp_full', params: { allowed: max, max, step } } };
  const since = input.since === null || input.since > now ? now : input.since;
  const stepMs = step * 60_000;
  const allowed = Math.min(max, 1 + Math.floor((now - since) / stepMs));
  if (allowed < max) return { allowed, nextAt: since + allowed * stepMs, reason: { code: 'ramp_growing', params: { allowed, max, step } } };
  return { allowed, reason: { code: 'ramp_full', params: { allowed, max, step } } };
}
