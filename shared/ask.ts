// What GET /api/ask answers and the Ask box on Now reads. Both sides import it from here, so they cannot drift.
// Pure: no I/O. The lead sentence is worded here in both wordings; every reason in a group comes from what the engine
// recorded or from shared/words.ts.
import type { Words } from './api.ts';
import { words } from './words.ts';

/** The questions the box can answer so far. */
export const ASK_QUESTIONS = ['waiting', 'merged', 'failed'] as const;
export type AskQuestion = (typeof ASK_QUESTIONS)[number];
export const isAskQuestion = (q: unknown): q is AskQuestion => (ASK_QUESTIONS as readonly unknown[]).includes(q);

/** The most tasks one group lists; `taskCount` has the full number. */
export const ASK_TASKS_MAX = 20;

export interface AskTask {
  id: string;
  title: string;
  projectName: string;
  /** When the wait began, the task merged or its latest try failed (epoch ms). */
  at: number;
  /** "Failed today" only: the task has merged since it failed. */
  mergedSince?: boolean;
}

export interface AskGroup {
  /** The reason, in both wordings. */
  text: Words;
  /** The project every task in the group belongs to; null for a group over all projects. */
  projectName: string | null;
  /** The number the group stands for: tasks waiting or merged, or the tries that failed. */
  count: number;
  /** All the tasks in the group; `tasks` lists at most ASK_TASKS_MAX of them: the longest wait first, or the newest first for merged and failed. */
  taskCount: number;
  tasks: AskTask[];
}

export interface AskAnswer {
  q: AskQuestion;
  lead: Words;
  /** Largest first. */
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

/** "3 tasks were merged today." With none, it says so. */
export function mergedLead(n: number): Words {
  if (n > 0) return { tech: `${n} merged today`, plain: `${n} ${n === 1 ? 'task was' : 'tasks were'} merged today.` };
  return { tech: 'nothing merged today', plain: 'Nothing has been merged today.' };
}

/** "5 tries failed on 3 tasks today. 1 of them has merged since." With none, it says so. */
export function failedLead(tries: number, tasks: number, mergedSince: number): Words {
  if (tries <= 0) return { tech: 'no failed tries today', plain: 'Nothing has failed today.' };
  const sinceTech = `${mergedSince} merged since`;
  const sincePlain = tasks === 1
    ? (mergedSince > 0 ? 'It has merged since.' : 'It has not merged since.')
    : mergedSince === 0 ? 'None of them has merged since.'
    : mergedSince === tasks ? 'All of them have merged since.'
    : `${mergedSince} of them ${mergedSince === 1 ? 'has' : 'have'} merged since.`;
  return {
    tech: `${tries} ${tries === 1 ? 'try' : 'tries'} failed · ${tasks} ${tasks === 1 ? 'task' : 'tasks'} · ${sinceTech}`,
    plain: `${tries} ${tries === 1 ? 'try' : 'tries'} failed on ${tasks} ${tasks === 1 ? 'task' : 'tasks'} today. ${sincePlain}`,
  };
}

/** What the box says to a question it cannot answer. */
export const UNKNOWN_QUESTION = 'VibMngr can answer these three questions so far.';

/** The words on the three buttons, which are also the questions typed text is compared with. */
export const ASK_BUTTONS: Record<AskQuestion, string> = { waiting: 'Why is it waiting?', merged: 'Merged today', failed: 'Failed today' };

export type Typed =
  | { kind: 'empty' }
  | { kind: 'question'; q: AskQuestion }
  | { kind: 'unknown' }
  | { kind: 'idea' };

const bare = (s: string) => s.trim().toLowerCase().replace(/[\s.!?,;:…]+$/u, '').replace(/\s+/g, ' ');

/**
 * What typed text is. 1. The words of a button: that answer. 2. A question (ends with "?" or starts with the word
 * "why"): failed, then waiting, then merged by its words; a "why" question about merging is about waiting. 3. Any other
 * question is not guessed at. 4. Everything else is an idea.
 */
export function classifyTyped(text: string): Typed {
  const t = text.trim();
  if (!t) return { kind: 'empty' };
  const same = bare(t);
  for (const q of ASK_QUESTIONS) if (same === bare(ASK_BUTTONS[q])) return { kind: 'question', q };
  const why = /^why\b/i.test(t);
  if (!t.endsWith('?') && !why) return { kind: 'idea' };
  if (/\b(failed|fail|broken)\b/i.test(t)) return { kind: 'question', q: 'failed' };
  if (/\b(waiting|stuck|stopped)\b|\bnothing happening\b/i.test(t)) return { kind: 'question', q: 'waiting' };
  if (/\b(merged|finished|done)\b/i.test(t)) return { kind: 'question', q: why ? 'waiting' : 'merged' };
  return { kind: 'unknown' };
}
