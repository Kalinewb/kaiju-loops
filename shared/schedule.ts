// When a person whose `runs` is a schedule should run (docs/ARCHITECTURE.md, roadmap C5). Pure: the caller gathers the facts.
import type { Runs } from './presets.ts';

/** How often a person runs every so many minutes when none is named. */
export const DEFAULT_EVERY_MINUTES = 10;
/** After how many merged tasks a person runs when none is named. */
export const DEFAULT_EVERY_N_MERGES = 5;
/** Fewer ready tasks than this is a low queue. */
export const QUEUE_LOW = 3;
/** Fewer open ideas than this is a low supply of ideas. */
export const IDEAS_LOW = 3;
/** The least time between two runs of a person who runs on a low queue or low ideas. */
export const MIN_GAP_MS = 10 * 60_000;

export const DAY_MS = 24 * 60 * 60_000;

export type ScheduleFacts = {
  /** Milliseconds. */
  now: number;
  /** When this person last ran; null when never. */
  lastRunAt: number | null;
  changesSince: number;
  mergesSince: number;
  readyTasks: number;
  openIdeas: number;
};

/** How long a rule waits after a run before time alone can make it due again; undefined for a rule that counts no time. */
export function scheduleGapMs(person: { runs: Runs; runs_arg: number | null }): number | undefined {
  const arg = person.runs_arg;
  switch (person.runs) {
    case 'every_minutes':
      return (arg !== null && arg >= 1 ? arg : DEFAULT_EVERY_MINUTES) * 60_000;
    case 'daily':
      return DAY_MS;
    case 'queue_low':
    case 'ideas_low':
      return MIN_GAP_MS;
    default:
      return undefined;
  }
}

/** Is a person with this way of running due now? 'always' and 'on_ask' are never scheduled; anything unknown is not due. */
export function scheduleDue(person: { runs: Runs; runs_arg: number | null }, facts: ScheduleFacts): boolean {
  const { now, lastRunAt } = facts;
  const waited = (ms: number): boolean => lastRunAt === null || now - lastRunAt >= ms;
  const arg = person.runs_arg;
  const gap = scheduleGapMs(person) ?? 0;
  switch (person.runs) {
    case 'every_minutes':
      return waited(gap);
    case 'every_n_merges':
      return facts.mergesSince >= (arg !== null && arg >= 1 ? arg : DEFAULT_EVERY_N_MERGES);
    case 'every_change':
      return facts.changesSince >= 1;
    case 'daily':
      return waited(gap);
    case 'queue_low':
      return facts.readyTasks < QUEUE_LOW && waited(gap);
    case 'ideas_low':
      return facts.openIdeas < IDEAS_LOW && waited(gap);
    default:
      return false;
  }
}
