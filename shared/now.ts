// What GET /api/now answers and the Now screen reads. Both sides import it from here, so they cannot drift.
import type { Words } from './api.ts';
import type { BoardCard } from './board.ts';
import type { NowFigures, RedMain, TeamMove } from './now-status.ts';

/** A task the owner stopped: it stays held until they press Start. */
export interface StoppedTask { id: string; title: string; projectName: string; status: Words }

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
  /** Tasks the owner stopped, the one stopped first first. Left out when none is stopped. */
  stopped?: StoppedTask[];
  /** Tasks in triage the product manager has stopped trying to shape, the longest wait first. Left out when there is none. */
  unshaped?: StoppedTask[];
  /** Projects whose full test run on the main line stands still, in the shape of `red`. Left out when there is none. */
  untested?: RedMain[];
}
