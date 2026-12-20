// May a loop start the next model job now (docs/ARCHITECTURE.md section 5, "Pace and budget")? Steady keeps the share
// used within the share of the week that has passed; fast has no such line. Ported in small from the weekly line of the
// old loop's usage script: no reserves, slack or 5-hour line. Pure: no I/O, and the caller passes `now`.

export interface PaceInput {
  goal: 'steady' | 'fast';
  /** The share of the week's limit this loop may use, 0 to 100. */
  weekSharePct: number;
  /** Epoch ms. */
  now: number;
  /** The provider's weekly window, epoch ms. */
  week: { startsAt: number; resetsAt: number };
  /** Percent of the weekly limit used, from the latest sample. Absent when the provider reports no limits. */
  usedPct?: number;
  /** The provider said a limit was hit and lifts at this time (epoch ms). */
  limitHitUntil?: number;
  /** The fallback for providers that report no limits: money spent this week against a weekly figure. */
  dollars?: { weeklyBudgetUsd: number; spentUsd: number };
}

export interface PaceDecision {
  run: boolean;
  /** Why it waits. The params are whole percents and an epoch ms time, for the words module to show. */
  cause?: { code: 'waiting_pace' | 'waiting_limit'; params: { used?: number; share?: number; next?: number } };
  /** When it may start again (epoch ms). Absent when no time would help. */
  until?: number;
  /** Percent of the week's limit (or weekly budget) used, unrounded. Null when nothing is known about this week. */
  used: number | null;
  /** Percent allowed by now, unrounded. Null under fast, which has no line. */
  allowed: number | null;
  engineers: 'normal' | 'max';
  hardTier: 'standard' | 'strong';
}

/** Room for floating point error, so that a loop runs at exactly the time it was told it could. */
const EPSILON = 1e-9;

function amount(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number of zero or more.`);
}

function check({ weekSharePct, now, week, usedPct, limitHitUntil, dollars }: PaceInput): void {
  amount(weekSharePct, 'The share of the week');
  if (weekSharePct > 100) throw new Error('The share of the week cannot be more than 100 percent.');
  amount(now, 'The current time');
  amount(week.startsAt, 'The start of the week');
  amount(week.resetsAt, 'The end of the week');
  if (week.resetsAt <= week.startsAt) throw new Error('The week must end after it starts.');
  if (usedPct !== undefined) amount(usedPct, 'The amount of the limit used');
  if (limitHitUntil !== undefined) amount(limitHitUntil, 'The time the limit lifts');
  if (dollars) {
    amount(dollars.weeklyBudgetUsd, 'The weekly budget');
    amount(dollars.spentUsd, 'The money spent');
  }
}

export function decidePace(input: PaceInput): PaceDecision {
  check(input);
  const { goal, weekSharePct, now, week: { startsAt, resetsAt }, usedPct, limitHitUntil, dollars } = input;
  const length = resetsAt - startsAt;

  // Figures for a week that has ended say nothing about the new one. Holding a loop on them would hold it for ever,
  // since only a running loop brings new figures.
  const current = now < resetsAt;
  // A weekly budget of zero has no percentage: it is handled as nothing to spend, below.
  const spentPct = dollars && dollars.weeklyBudgetUsd > 0 ? (dollars.spentUsd / dollars.weeklyBudgetUsd) * 100 : undefined;
  const used = current ? usedPct ?? spentPct ?? null : null;
  const noBudget = usedPct === undefined && dollars?.weeklyBudgetUsd === 0;

  const elapsed = Math.min(1, Math.max(0, (now - startsAt) / length));
  const allowed = goal === 'fast' ? null : noBudget ? 0 : weekSharePct * elapsed;

  const decision: PaceDecision = {
    run: true,
    used,
    allowed,
    engineers: goal === 'fast' ? 'max' : 'normal',
    hardTier: goal === 'fast' ? 'strong' : 'standard',
  };
  const wait = (code: 'waiting_pace' | 'waiting_limit', next?: number): PaceDecision => ({
    ...decision,
    run: false,
    cause: {
      code,
      params: {
        ...(used !== null && { used: Math.round(used) }),
        ...(allowed !== null && { share: Math.round(allowed) }),
        ...(next !== undefined && { next }),
      },
    },
    ...(next !== undefined && { until: next }),
  });

  if (limitHitUntil !== undefined && limitHitUntil > now) return wait('waiting_limit', limitHitUntil);

  // The dollar figure is not a provider limit, so only a reported one stops a fast loop.
  if (goal === 'fast') return current && usedPct !== undefined && usedPct >= 100 ? wait('waiting_limit', resetsAt) : decision;

  // Nothing may ever be spent: a new week changes nothing, so there is no time to name.
  if (weekSharePct === 0 || noBudget) return wait('waiting_pace');
  if (used === null || used <= (allowed as number) + EPSILON) return decision;

  // The time the line reaches what is used; a share that is already used up waits for the reset.
  return wait('waiting_pace', Math.min(resetsAt, Math.ceil(startsAt + (used / weekSharePct) * length)));
}
