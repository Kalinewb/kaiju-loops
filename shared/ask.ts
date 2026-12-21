// What GET /api/ask answers and the Ask box on Now reads. Both sides import it from here, so they cannot drift.
// Pure: no I/O. The lead sentence is worded here in both wordings; every reason in a group comes from what the engine
// recorded or from shared/words.ts.
import type { Words } from './api.ts';
import { words } from './words.ts';

/** The questions the box can answer so far. */
export const ASK_QUESTIONS = ['waiting'] as const;
export type AskQuestion = (typeof ASK_QUESTIONS)[number];
export const isAskQuestion = (q: unknown): q is AskQuestion => (ASK_QUESTIONS as readonly unknown[]).includes(q);

/** The most tasks one group lists; `taskCount` has the full number. */
export const ASK_TASKS_MAX = 20;

export interface AskTask {
  id: string;
  title: string;
  projectName: string;
  /** When the wait began (epoch ms). */
  at: number;
}

export interface AskGroup {
  /** The reason, in both wordings. */
  text: Words;
  /** The project every task in the group belongs to; null for a group over all projects. */
  projectName: string | null;
  /** The number the group stands for. */
  count: number;
  /** All the tasks in the group; `tasks` lists at most ASK_TASKS_MAX of them, the longest wait first. */
  taskCount: number;
  tasks: AskTask[];
}

export interface AskAnswer {
  q: AskQuestion;
  lead: Words;
  /** Largest first, then the longest waiting. */
  groups: AskGroup[];
}

/**
 * "11 tasks are waiting." or "1 task is waiting." With none, the words for nothing waiting, and when nobody is at work
 * the reason for that after them (`idle`).
 */
export function waitingLead(n: number, idle: Words | null = null): Words {
  if (n > 0) return { tech: `${n} ${n === 1 ? 'task' : 'tasks'} waiting`, plain: `${n} ${n === 1 ? 'task is' : 'tasks are'} waiting.` };
  const none = words('waiting_nothing');
  return idle ? { tech: `${none.tech} · ${idle.tech}`, plain: `${none.plain} ${idle.plain}` } : { tech: none.tech, plain: none.plain };
}
