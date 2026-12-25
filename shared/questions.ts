// The questions the owner is asked ("Needs you"), as the server sends them and the web app draws them.
import type { Words } from './api.ts';
import type { QuestionSpec } from './flow.ts';

export type QuestionKind = QuestionSpec['kind'];
export type QuestionChoice = QuestionSpec['choices'][number];

/** One open question, as GET /api/questions sends it. */
export interface OpenQuestion {
  id: string;
  kind: QuestionKind;
  /** The project's name, when the question belongs to one. */
  project: string | null;
  /** The project's id, when the question belongs to one. */
  projectId?: string | null;
  taskId: string | null;
  taskTitle: string | null;
  /** What stands still until this is answered. */
  blocks: string | null;
  body: Words;
  choices: QuestionChoice[];
  /** False while a task is on hold for this question: without the question nothing could release it. */
  canDismiss: boolean;
  /** Set when words can go with the answer: sent as `text` with a `retry` choice, the next engineer is told them. */
  takesAnswer?: true;
}

/**
 * The questions to show while `chosen` is the project picked in the top bar ('all' for every project), and how many
 * are left out. A question that belongs to no project is always shown.
 */
export function questionsInScope(questions: readonly OpenQuestion[], chosen: string): { shown: OpenQuestion[]; hidden: number } {
  const shown = questions.filter((q) => chosen === 'all' || !q.projectId || q.projectId === chosen);
  return { shown, hidden: questions.length - shown.length };
}

/** The line that says what is left out, or null when nothing is. */
export function elsewhereLine(hidden: number): string | null {
  if (hidden < 1) return null;
  return hidden === 1 ? '1 more thing waits for you in another project.' : `${hidden} more things wait for you in other projects.`;
}
