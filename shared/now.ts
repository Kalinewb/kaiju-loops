// What GET /api/now answers and the Now screen reads. Both sides import it from here, so they cannot drift.
import type { BoardCard } from './board.ts';
import type { NowFigures, RedMain, TeamMove } from './now-status.ts';

export interface NowAnswer {
  /** How many projects exist. With none, the screen offers to add one. */
  projects: number;
  /** When "today" began for the reader (epoch ms), as they asked for it. */
  since: number;
  /** Ready tasks come in the order they are taken, work under way oldest first, merged tasks newest first. */
  cards: BoardCard[];
  red: RedMain[];
  figures: NowFigures;
  /** The newest first. */
  moves: TeamMove[];
}
