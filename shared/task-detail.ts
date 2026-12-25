// What a card's detail panel is given, and its five-step strip (docs/design/screens.md "Now"). Pure: the server words
// every line, so there is nothing to make up here.
import type { Words } from './api.ts';
import { boardColumns } from './board.ts';
import type { BoardCard, ColumnKey } from './board.ts';
import type { Stage } from './flow.ts';

/** The most characters a hint may have, counted after trimming. The server refuses a longer one; the box says so first. */
export const HINT_MAX = 1000;

/** One try at the task, e.g. "Attempt 1 · built · tests failed after 25 seconds". */
export interface AttemptLine { n: number; text: Words }

/** Someone the task can be given to. The technical label may name a model; the plain one never does. */
export interface AssigneeChoice { value: string; label: Words }

export interface TaskDetail extends Pick<BoardCard, 'id' | 'stage' | 'priority' | 'title' | 'projectName' | 'status' | 'problem' | 'stuck' | 'line'> {
  /** Oldest first; empty when nobody has tried yet. */
  attempts: AttemptLine[];
  assignees: AssigneeChoice[];
  /** The `value` of the choice in force. */
  assigned: string;
  /** Why it is assigned that way. */
  reason: Words;
  /** Which part of the plan the task builds; left out when no part is linked to it. */
  part?: Words;
  /** The id of the newest job of this task, the one GET /api/jobs/:id/log reads; left out when the task has no job yet. */
  logJob?: string;
  /** Present only when the owner's Start can put the task back in the queue: it is held by the owner's Stop and by nothing else. */
  canStart?: true;
}

export interface Step { key: ColumnKey; name: string; state: 'done' | 'current' | 'todo' }

const STEPS: readonly { key: ColumnKey; name: string }[] = [
  { key: 'ready', name: 'Ready' },
  { key: 'building', name: 'Building' },
  { key: 'tests', name: 'Tests' },
  { key: 'review', name: 'Review' },
  { key: 'merged', name: 'Merged' },
];

/**
 * The strip for a stage. The current step is the board column the card sits in, so the two cannot disagree. A stage with
 * no column (being shaped, held, dropped) has no current step.
 */
export function taskSteps(stage: Stage): Step[] {
  const column = boardColumns([{ stage, mergedAt: 0 } as BoardCard], 0).find((c) => c.cards.length > 0)?.key;
  const current = STEPS.findIndex((s) => s.key === column);
  return STEPS.map((s, i) => ({ ...s, state: i === current ? 'current' : i < current ? 'done' : 'todo' }));
}
