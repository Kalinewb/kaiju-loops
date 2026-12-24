// Wordings: undo and restore.
import type { Template } from './words-parts.ts';
import { text, taskPlace } from './words-parts.ts';
import { tokenLevelTitle } from './token-levels.ts';

export const UNDO_WORDS_1 = {
  // Undo was refused. The optional param `table` (the kind of record, never shown in plain) is read by the technical wording only.
  undo_not_found: { tech: (p) => `undo refused: change ${text(p.table, 'unknown')} was not found in the change log`, plain: () => 'There is nothing to undo here. It may be older than VibMngr keeps, or it was never made.' },
  undo_already: { tech: (p) => `undo refused: change ${text(p.table, 'unknown')} was already undone`, plain: () => 'This was already undone, so nothing was changed.' },
  undo_changed_since: { tech: (p) => `undo refused: row of ${text(p.table, 'unknown')} was changed after the change, so undoing it would lose the newer change`, plain: () => 'This was changed again after that, so undoing it now would lose the newer change. Nothing was changed.' },
  // A change to a task was taken back (or put back again). tech: from, to (stage keys), change (the change id).  plain: from, to (stage keys, shown by their plain names).
  task_undone: {
    tech: (p) => `undo: change ${text(p.change, 'unknown')} to the task taken back, stage ${text(p.from, 'unknown')} -> ${text(p.to, 'unknown')}`,
    plain: (p) => {
      const from = taskPlace(text(p.from, '')), to = taskPlace(text(p.to, ''));
      return from && to && from !== to ? `A change to this task was taken back. It was ${from} and is now ${to}.`
        : to ? `A change to this task was taken back. It is ${to}.` : 'A change to this task was taken back.';
    },
  },
  restore_newer_work: { tech: () => 'undo refused: the row could not be written back, a newer row has taken its place', plain: () => 'This cannot be put back, because newer work has taken its place. Nothing was changed.' },
  restore_person_gone: { tech: () => 'undo refused: the row could not be written back, the person it names no longer exists', plain: () => 'This cannot be put back, because the person it names is not there any more. Nothing was changed.' },
  restore_team_gone: { tech: () => 'undo refused: the loop setting could not be written back, the preset it names no longer exists', plain: () => 'This cannot be put back, because the team it names is not there any more. Nothing was changed.' },
  restore_need_gone: { tech: () => 'undo refused: the row could not be written back, a row it references no longer exists', plain: () => 'This cannot be put back, because something it needs is not there any more. Nothing was changed.' },
  restore_circle: { tech: () => 'undo refused: the old dependencies would close a dependency cycle between tasks', plain: () => 'Putting back what this task waited for would make tasks wait for each other in a circle, so it was left as it is. Nothing was changed.' },
} satisfies Record<string, Template>;

export const UNDO_WORDS_2 = {
  undo_unknown_table: { tech: (p) => `undo refused: ${text(p.table, 'unknown')} is not registered as undoable`, plain: () => 'This kind of change cannot be undone, so nothing was changed.' },
  undo_needs_full: { tech: (p) => `undo refused: a change of ${text(p.table, 'unknown')} needs a full token`, plain: (p) => {
    const onThePlan = p.table === 'plan_item_state' ? 'drop something from the plan'
      : p.table === 'plan_item_edit' ? 'change what the plan says'
      : p.table === 'plan_item_adds' ? 'take this out of the plan or put it back'
      : p.table === 'plan_item_suggestion' ? 'decide to keep something that was suggested for dropping'
      : undefined;
    return onThePlan
      ? `This token cannot undo that. Only you, or an access token for "${tokenLevelTitle('full')}", can ${onThePlan}. Nothing was changed.`
      : 'This token cannot undo that. Changing which AI providers there are needs a token for "Everything", or you in the app. Nothing was changed.';
  } },
} satisfies Record<string, Template>;

export const UNDO_WORDS_3 = {
  undo_task_was_made: { tech: () => 'undo refused: the line has no earlier row because the change made the task, and undoing would delete it', plain: () => 'This task was made by that change, so taking the change back would remove the task and everything it holds. It was left as it is. Nothing was changed.' },
} satisfies Record<string, Template>;

/** The four reasons Undo is refused. */
export const UNDO_CODES = ['undo_not_found', 'undo_already', 'undo_changed_since', 'undo_unknown_table'] as const satisfies readonly (keyof typeof UNDO_WORDS_1 | keyof typeof UNDO_WORDS_2 | keyof typeof UNDO_WORDS_3)[];
/** The five reasons an Undo cannot put a row back. */
export const RESTORE_CODES = ['restore_newer_work', 'restore_person_gone', 'restore_team_gone', 'restore_need_gone', 'restore_circle'] as const satisfies readonly (keyof typeof UNDO_WORDS_1 | keyof typeof UNDO_WORDS_2 | keyof typeof UNDO_WORDS_3)[];
