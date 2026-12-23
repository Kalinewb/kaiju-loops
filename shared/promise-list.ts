// What "Check the promises" shows: the sentences the app must keep, what is not included, and whether they still fit the
// mock they were written from (GET /api/projects/:id/promises). Types, and how long a writing may take.
import type { WordCode } from './words.ts';

/** The most one writing of the list may take. The page names it, in minutes. */
export const PROMISES_MAX_SECONDS = 300;

export interface PromiseLine {
  /** Stays the same while the line is there, also when it is changed or goes over to a list written again. */
  id: string;
  kind: 'promise' | 'not_included';
  text: string;
  /** 'owner' once the owner added or changed it: such a line goes over to a list written again. */
  by: 'ai' | 'owner';
}

export interface PromiseState {
  /** The mock is done, the owner chose Keep or Remove for everything it added, and the project is still being set up. */
  can_make: boolean;
  /** How many of the things the mock added have no choice yet. */
  undecided: number;
  state: 'none' | 'waiting' | 'writing' | 'done' | 'failed';
  /** Empty unless the state is 'done'. */
  lines: PromiseLine[];
  /** The mock or a choice on it is different from what the list was written from. The lines stay as they are. */
  outdated: boolean;
  /** Why the list has not been picked up yet; present only while the state is 'waiting'. */
  wait?: { code: WordCode; tech: string; plain: string };
  /** There is a finished list from before to go back to; present only while the state is 'waiting' or 'failed'. */
  back?: true;
  failure: { code: WordCode; tech: string; plain: string } | null;
  /** What every writing of the list for this project has cost together. */
  cost_usd: number;
  /** Present only when some of that work reported no price, so `cost_usd` leaves it out. */
  cost_partial?: true;
}
