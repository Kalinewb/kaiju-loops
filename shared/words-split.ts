// Wordings: the product manager's split of a task.
import type { Template } from './words-parts.ts';
import { text, count, plural, attempt, project } from './words-parts.ts';

/** "The product manager's part 2", or the same without a number. */
const partOf = (v: unknown) => (count(v) === undefined ? 'One of the product manager\'s parts' : `The product manager's part ${count(v)}`);
/** What can be wrong with a part of a split answer: [technical, plain after the part's name]. */
const PART_TITLE: Record<string, [string, string]> = {
  unreadable: ['it is not an object', 'could not be read'], missing: ['no title', 'has no title'],
  long: ['the title is too long', 'has a title that is too long'], body: ['no description', 'has no description'],
};
const PART_CHECKS: Record<string, [string, string]> = {
  none: ['no checks', 'has no checks'], command: ['a check has no command', 'has a check with no command'],
  expect: ['a check has no valid expect', 'has a check that does not say what a pass looks like'],
};
const PART_FILES: Record<string, [string, string]> = {
  none: ['no files', 'names no files'], unreadable: ['a file is not text', 'has a file that could not be read'],
  outside: ['a file is outside the repository or covers all of it', 'has a file that is not inside the project, or that covers the whole project'],
};

/** How the last counted try ended, by its code: one plain sentence for the question below. Any other code has none. */
const LAST_TRY: Record<string, string> = {
  checks_failed: 'In the last try the change was built, but the tests did not pass.',
  build_failed: 'The last try produced no usable change.',
  review_blocked: 'In the last try the reviewer found problems that had to be fixed first.',
  guard_blocked: 'The last try broke one of the project\'s rules for changes.',
  // True for a clash, for tests that failed together with newer work, and for a change that was taken back out.
  conflict: 'The change from the last try could not be added to the main line.',
};
const lastTry = (v: unknown) => (Object.hasOwn(LAST_TRY, text(v, '')) ? ` ${LAST_TRY[text(v, '')]}` : '');

export const SPLIT_WORDS_1 = {
  // ---------- the product manager's split of a task that used up its tries (docs/ARCHITECTURE.md "Retries and escalation") ----------
  // The task waits for the split. tech: n.  plain: none.
  split_waiting: {
    tech: (p) => `waiting for the product manager to split the task${count(p.n) === undefined ? '' : ` after ${plural(count(p.n)!, 'counted attempt', 'counted attempts')}`}`,
    plain: () => 'The engineers used up their tries, so the product manager is cutting this task into smaller parts. Nothing else runs on it meanwhile.',
  },
  // The product manager could not run on the machine too often in a row while splitting: no more tries until the task is changed. tech: n.  plain: n.
  split_machine_stopped: {
    tech: (p) => `split stopped after ${count(p.n) ?? 'several'} environment failures in a row, until the task is changed`,
    plain: (p) => `The product manager could not run on the computer ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row while splitting this task, so it has stopped trying instead of trying for ever. You can drop this task, or change it and put it back in the queue.`,
  },
  // The task was cut up: it is dropped and its parts are ready. One line of the task's history. tech: keys, n.  plain: parts, titles (the names of the new tasks).
  split_done: {
    tech: (p) => `split into ${text(p.keys, 'smaller tasks')}${count(p.n) === undefined ? '' : ` after ${plural(count(p.n)!, 'counted attempt', 'counted attempts')}`}; the task is dropped`,
    plain: (p) => `The product manager split this task into ${count(p.parts) === undefined ? 'smaller tasks' : plural(count(p.parts)!, 'smaller task', 'smaller tasks')}${text(p.titles, '') ? `: ${text(p.titles, '')}` : ''}. They are ready to be built, and this task is dropped.`,
  },
  // Why a split answer was refused. Each plain text is one sentence that names the part and never repeats what the model wrote.
  // The answer is not an object with a yes or no in it.
  split_unreadable: {
    tech: () => 'split answer refused: it is not an object with a can_split flag',
    plain: () => 'The answer about splitting the task could not be read, so nothing was changed.',
  },
  // The parts of a split could not be saved, so nothing was changed. tech: detail (the error's own text).
  split_failed: {
    tech: (p) => `split not written: the parts could not be saved and the split was undone${p.detail ? `: ${text(p.detail, '')}` : ''}`,
    plain: () => 'The product manager cut the task up, but the parts could not be saved, so nothing was changed.',
  },
} satisfies Record<string, Template>;

export const SPLIT_WORDS_2 = {
  // The product manager said it cannot be split.
  split_declined: {
    tech: () => 'split answer: can_split is false',
    plain: () => 'The product manager says the task cannot be split into separate parts.',
  },
  // Too few or too many parts. tech: n, min, max.  plain: n, min, max.
  split_count: {
    tech: (p) => `split answer refused: ${count(p.n) ?? '?'} part(s), a split has ${count(p.min) ?? 2} to ${count(p.max) ?? 5}`,
    plain: (p) => (count(p.n) ?? 0) > (count(p.max) ?? 5) ? `A split may have at most ${count(p.max) ?? 5} parts.` : `A split needs at least ${count(p.min) ?? 2} parts.`,
  },
  // A part has no usable title or description. tech: part, problem (unreadable, missing, long, body).  plain: part, problem.
  split_part_title: {
    tech: (p) => `split answer refused: part ${count(p.part) ?? '?'}: ${PART_TITLE[text(p.problem, '')]?.[0] ?? 'title or description not usable'}`,
    plain: (p) => `${partOf(p.part)} ${PART_TITLE[text(p.problem, '')]?.[1] ?? 'has no usable title or description'}.`,
  },
  // A part has no usable checks. tech: part, problem (none, command, expect).  plain: part, problem.
  split_part_checks: {
    tech: (p) => `split answer refused: part ${count(p.part) ?? '?'}: ${PART_CHECKS[text(p.problem, '')]?.[0] ?? 'checks not usable'}`,
    plain: (p) => `${partOf(p.part)} ${PART_CHECKS[text(p.problem, '')]?.[1] ?? 'has no usable checks'}.`,
  },
  // A part has no usable files. tech: part, problem (none, unreadable, outside).  plain: part, problem.
  split_part_files: {
    tech: (p) => `split answer refused: part ${count(p.part) ?? '?'}: ${PART_FILES[text(p.problem, '')]?.[0] ?? 'files not usable'}`,
    plain: (p) => `${partOf(p.part)} ${PART_FILES[text(p.problem, '')]?.[1] ?? 'has no usable files'}.`,
  },
  // Two parts would touch the same files, so they could not be built side by side. tech: a, b.  plain: a, b.
  split_overlap: {
    tech: (p) => `split answer refused: parts ${count(p.a) ?? '?'} and ${count(p.b) ?? '?'} have files that overlap`,
    plain: (p) => count(p.a) === undefined || count(p.b) === undefined
      ? 'Two of the product manager\'s parts would touch the same files, so they could not be built side by side.'
      : `The product manager's part ${count(p.a)} and part ${count(p.b)} would touch the same files, so they could not be built side by side.`,
  },
  // The question asked when a task used up its tries and could not be split. tech: n, last, detail.  plain: n, last_code (the code the last counted try ended with), reason (the refusal's own plain text).
  question_cannot_split: {
    tech: (p) => `attempt cap reached after ${count(p.n) ?? '?'} counted attempts${p.last ? `; last: ${text(p.last, '')}` : ''}; split not possible${p.detail ? `: ${text(p.detail, '')}` : ''}`,
    plain: (p) => `The engineers tried ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} and did not get it working, and splitting it into smaller parts did not work either.${lastTry(p.last_code)}${text(p.reason, '') ? ` ${text(p.reason, '')}` : ''} Tell them what to try next, or drop the task.`,
  },
} satisfies Record<string, Template>;

/** The codes of the split step: the wait, the event, why an answer was refused, and the question when it cannot be split. */
export const SPLIT_CODES = ['split_waiting', 'split_machine_stopped', 'split_done', 'split_unreadable', 'split_declined', 'split_count', 'split_part_title', 'split_part_checks', 'split_part_files', 'split_overlap', 'split_failed', 'question_cannot_split'] as const satisfies readonly (keyof typeof SPLIT_WORDS_1 | keyof typeof SPLIT_WORDS_2)[];
