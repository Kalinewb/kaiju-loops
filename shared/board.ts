// The Now board's five columns (docs/design/screens.md "Now"). Pure: the caller passes the start of the day, so there is
// no clock here. The server words the status and problem lines; this only sorts cards into columns and keeps their order.
import type { Words } from './api.ts';
import type { Stage } from './flow.ts';
import type { Priority } from './pick.ts';

export interface BoardCard {
  id: string;
  stage: Stage;
  priority: Priority;
  title: string;
  projectName: string;
  /** What is happening and for how long. */
  status: Words;
  /** Who has the task; left out once merged. */
  assignee?: Words;
  /** The name of the person who has the task; left out when no person does (merged, kept by the owner, nobody). */
  person?: string;
  /** Why the last attempt failed, when it did. */
  problem?: Words;
  /** Why the task is not moving, when the stuck detector says so. */
  stuck?: Words;
  /**
   * Whether the task is moving, waiting or failed, which E-ink draws as the card's line style. It adds to the words and
   * never replaces them. Left out once merged.
   */
  line?: 'moving' | 'waiting' | 'failed';
  /** Epoch ms, set once merged. */
  mergedAt?: number;
}

export type ColumnKey = 'ready' | 'building' | 'tests' | 'review' | 'merged';
export interface BoardColumn { key: ColumnKey; name: string; cards: BoardCard[] }

const COLUMNS: readonly { key: ColumnKey; name: string }[] = [
  { key: 'ready', name: 'Ready' },
  { key: 'building', name: 'Building' },
  { key: 'tests', name: 'Tests' },
  { key: 'review', name: 'Review' },
  { key: 'merged', name: 'Merged today' },
];

// Ideas still being shaped, held tasks and dropped ones are not on the board. Merging is the end of Review.
const COLUMN_OF: Record<Stage, ColumnKey | null> = {
  triage: null, ready: 'ready', building: 'building', tests: 'tests', review: 'review', merging: 'review', merged: 'merged', held: null, dropped: null,
};

/** The name of the board column a stage is shown in, or null for a stage that is not on the board (or not a stage). */
export function boardColumnName(stage: string): string | null {
  if (!Object.hasOwn(COLUMN_OF, stage)) return null;
  const key = COLUMN_OF[stage as Stage];
  return key === null ? null : COLUMNS.find((c) => c.key === key)?.name ?? null;
}

/** All five columns, empty ones included. A merged card counts only if it merged at or after `startOfDay`. */
export function boardColumns(cards: readonly BoardCard[], startOfDay: number): BoardColumn[] {
  const shown = cards.filter((c) => c.stage !== 'merged' || (c.mergedAt !== undefined && c.mergedAt >= startOfDay));
  return COLUMNS.map((col) => ({ ...col, cards: shown.filter((c) => COLUMN_OF[c.stage] === col.key) }));
}

export const PRIORITY_LETTER: Record<Priority, { letter: 'C' | 'H' | 'M' | 'L'; word: string }> = {
  critical: { letter: 'C', word: 'Critical' },
  high: { letter: 'H', word: 'High' },
  medium: { letter: 'M', word: 'Medium' },
  low: { letter: 'L', word: 'Low' },
};
