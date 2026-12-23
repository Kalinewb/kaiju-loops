// What "Try the mock" shows: a clickable mock of the app, drawn in the chosen look, and what the owner keeps or removes of
// the things they did not ask for (GET and POST /api/projects/:id/mock).
import type { WordCode } from './words.ts';

/** The most one mock may take: the server gives its job this long, and the page names it while the owner waits. */
export const MOCK_MAX_SECONDS = 600;

export interface MockState {
  /** A look is chosen for the newest summary and the project is still being set up, so a mock can be asked for. */
  can_make: boolean;
  state: 'none' | 'waiting' | 'making' | 'done' | 'failed';
  /** The whole locked page while the state is 'done', else null. The server builds it from an answer it has checked. */
  page: string | null;
  /** The screens of the page in order; empty unless the state is 'done'. */
  screens: { id: string; title: string }[];
  /** What the mock added that was not asked for. `kept` is the owner's choice: null until they make one. */
  added: { screen: string; part: string; text: string; kept: boolean | null }[];
  /**
   * What the owner kept or removed in earlier mocks of this round that this mock does not list in `added` again. `n` names
   * an entry for a later choice. `kept` is null once the owner has taken the choice back. Present only while the state is
   * 'done' and there is such an entry.
   */
  earlier?: { n: number; text: string; kept: boolean | null }[];
  /** Why the mock has not been picked up yet; present only while the state is 'waiting'. */
  wait?: { code: WordCode; tech: string; plain: string };
  /** There is a finished mock from before to go back to; present only while the state is 'waiting' or 'failed'. */
  back?: true;
  failure: { code: WordCode; tech: string; plain: string } | null;
  /** What every mock for this project has cost together. */
  cost_usd: number;
  /** Present only when some of that work reported no price, so `cost_usd` leaves it out. */
  cost_partial?: true;
}
