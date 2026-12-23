// What "Choose a look" shows: the three example screens drawn from the summary of the start talk, and the one the owner
// chose (GET and POST /api/projects/:id/looks).
import type { WordCode } from './words.ts';

/** The most the owner may write about the screens they saw. */
export const MAX_LOOK_NOTE = 500;

/** The most one drawing may take: the server gives its job this long, and the page names it while the owner waits. */
export const LOOKS_MAX_SECONDS = 300;

export interface Looks {
  /** The start talk has a summary and the project is still being set up, so screens can be asked for. */
  can_draw: boolean;
  state: 'none' | 'waiting' | 'drawing' | 'done' | 'failed';
  /** Three screens while the state is 'done', else none. `css` and `html` are model output that the server has checked. */
  looks: { name: string; line: string; css: string; html: string }[];
  /** Which of `looks` the owner chose, or null. */
  chosen: number | null;
  /** Why the screens have not been picked up yet; present only while the state is 'waiting'. */
  wait?: { code: WordCode; tech: string; plain: string };
  /** There is a finished drawing from before to go back to; present only while the state is 'waiting' or 'failed'. */
  back?: true;
  failure: { code: WordCode; tech: string; plain: string } | null;
  /** What every drawing for this project has cost together. */
  cost_usd: number;
  /** Present only when some of that work reported no price, so `cost_usd` leaves it out. */
  cost_partial?: true;
}
