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
  taskId: string | null;
  taskTitle: string | null;
  /** What stands still until this is answered. */
  blocks: string | null;
  body: Words;
  choices: QuestionChoice[];
  /** False while a task is on hold for this question: without the question nothing could release it. */
  canDismiss: boolean;
}
