// What the Insights charts are given, and how their figures are written. The types match what the read functions of
// server/insights.ts return (the test passes those results in, so the compiler checks it), but nothing here imports the
// server: the web app imports this file only. Pure functions, no I/O.
import type { Words } from './api.ts';
import { MONTHS } from './day-month.ts';

/** Why a figure has nothing to rest on, in both wordings. */
export type Note = Words & { code: string };

export interface Figure {
  /** How many records the figure rests on. */
  basis: number;
  /** Set when there are none: the words to show instead of a zero share or average. */
  note: Note | null;
}

export interface ProjectRef { projectId: string; name: string }

export type TimeGroup = 'waiting' | 'building' | 'tests' | 'review' | 'held' | 'asleep';

/** "Merged": `total` is all projects, `projects` each on its own. */
export interface MergedFigures extends Figure {
  total: number;
  projects: readonly (ProjectRef & Figure & { merged: number })[];
}

/** "Attempts that ended in a merge". `share` is null with no attempts. */
export interface MergedShareFigures {
  projects: readonly (ProjectRef & Figure & { merged: number; attempts: number; share: number | null })[];
}

/** "Cost per merged task", in US dollars at API prices. `usdPerTask` is null with nothing to rest on. */
export interface CostPerTaskFigures {
  projects: readonly (ProjectRef & Figure & { merged: number; spentUsd: number; usdPerTask: number | null })[];
}

/** "Spent on work that did not merge". */
export interface UnmergedSpendFigures {
  projects: readonly (ProjectRef & Figure & { unmergedUsd: number; totalUsd: number })[];
}

/** "Where does an attempt's time go?" `groups` is what the bar draws, `phases` the recorded phases behind it. */
export interface TimeFigures {
  includesAsleep: boolean;
  projects: readonly (ProjectRef & Figure & {
    totalMs: number;
    phases: readonly { phase: string; ms: number; share: number | null }[];
    groups: readonly { group: TimeGroup; ms: number; share: number | null }[];
  })[];
}

/** "How many merged each day?": every day of the range, days with none included. `day` is YYYY-MM-DD. */
export interface PerDayFigures {
  projects: readonly (ProjectRef & Figure & { days: readonly { day: string; merged: number }[] })[];
}

/** "Why do attempts fail?": largest first, each reason in both wordings. */
export interface FailureFigures {
  projects: readonly (ProjectRef & Figure & {
    reasons: readonly (Words & { code: string; attempts: number })[];
  })[];
}

/** "Who spends the money?": by the template of the person who ran; `template` is null when no person is on record. */
export interface SpendFigures {
  projects: readonly (ProjectRef & Figure & {
    totalUsd: number;
    templates: readonly { template: string | null; usd: number; share: number | null }[];
  })[];
}

/** Everything the charts draw, one read function each. */
export interface InsightsData {
  merged: MergedFigures;
  share: MergedShareFigures;
  cost: CostPerTaskFigures;
  unmerged: UnmergedSpendFigures;
  time: TimeFigures;
  perDay: PerDayFigures;
  failures: FailureFigures;
  spend: SpendFigures;
}

/** A project's typical test run and the test slots of its machine; every machine field is null with no machine. */
export interface TestRun {
  projectId: string;
  /** Median whole minutes of a finished test run (at least 1), or null with no history. */
  minutes: number | null;
  samples: number;
  machineId: string | null;
  machineName: string | null;
  testSlots: number | null;
}

/** The body of GET /api/insights: the range the figures cover, whether sleeping time is counted, the figures, and job labels. */
export interface InsightsAnswer {
  since: number;
  until: number;
  asleep: boolean;
  data: InsightsData;
  /** Each person template value, with its plain label ('engineer' is 'Engineer'). */
  jobNames: Record<string, string>;
  /** Each project's typical test run, ordered by project name. */
  testRuns?: TestRun[];
}

/** The first thing a chart says when there is no project at all. */
export const NO_PROJECTS: Note = {
  code: 'no_projects',
  tech: 'no projects rows',
  plain: 'There is no project yet, so there is nothing to show.',
};

/** What a figure says when it is missing although nothing recorded why (it should not happen; it is never a zero). */
export const NOT_ENOUGH: Note = {
  code: 'not_enough',
  tech: 'figure is null and has no note',
  plain: 'There is not enough yet to work this out.',
};

/** Said about money: the figures are what the work would cost at the AI providers' list prices. */
export const DOLLAR_NOTE = 'Dollar figures are estimates at API prices, not a bill.';

/** What a person sees for spend that has no person on record, and for a job the screen has no name for. */
export const NO_PERSON_PLAIN = 'Work with no person on record';
export const UNNAMED_JOB_PLAIN = 'Another job';

/** The bar's groups in the order they are drawn, each with its words. Merging runs checks, so it counts as tests. */
export const TIME_GROUPS: readonly { group: TimeGroup; words: Words }[] = [
  { group: 'waiting', words: { tech: 'waiting_* phases', plain: 'Waiting to start' } },
  { group: 'building', words: { tech: 'building', plain: 'Building' } },
  { group: 'tests', words: { tech: 'tests, waiting_tests, merging', plain: 'Checks and tests' } },
  { group: 'review', words: { tech: 'review', plain: 'Review' } },
  { group: 'held', words: { tech: 'held', plain: 'Held back' } },
  { group: 'asleep', words: { tech: 'asleep', plain: 'Machine asleep' } },
];

/** The groups in which a model is doing the work (the finding box's "model work"). */
export const MODEL_WORK_GROUPS: readonly TimeGroup[] = ['building', 'review'];

const en = new Intl.NumberFormat('en-US');
export const count = (n: number): string => en.format(n);

/** "25%". A share that is more than nothing but rounds to nothing is "<1%", never "0%". Null (no basis) is null. */
export function percent(share: number | null): string | null {
  if (share === null || !Number.isFinite(share)) return null;
  const whole = Math.round(share * 100);
  return whole === 0 && share > 0 ? '<1%' : `${whole}%`;
}

const wholeDollars = new Intl.NumberFormat('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const centDollars = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** US dollars: whole dollars from $1 up, cents below (so a small sum is never "$0"), or with `cents` always (a price per task). */
export const usd = (amount: number, cents = false): string => `$${(cents || amount < 1 ? centDollars : wholeDollars).format(amount)}`;

/** "312 h", "43 min", "20 s". */
export function duration(ms: number): string {
  if (ms >= 3_600_000) return `${Number((ms / 3_600_000).toFixed(ms >= 36_000_000 ? 0 : 1))} h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 1000)} s`;
}


/** "2026-12-15" as "15 Dec". Anything else comes back as it is. */
export function shortDay(day: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(day);
  const month = m ? MONTHS[Number(m[1]) - 1] : undefined;
  return m && month ? `${Number(m[2])} ${month}` : day;
}
