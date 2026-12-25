// Wordings: ideas and feedback.
import type { Template, WordParams } from './words-parts.ts';
import { text, count, plural, project, since } from './words-parts.ts';
import { PROVIDER_KINDS } from './words-waits.ts';

/** What is said about an idea while the project's computer is away; reads without a name and without a time. */
const ideaAway = (p: WordParams) => {
  const name = text(p.machineName, '');
  return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. The product manager shapes the idea when it is back.${p.paused ? ` ${IDEA_BUILT_LATER}` : ''}`;
};
/** A paused loop's idea is shaped, but nothing is built until the loop runs. */
const IDEA_BUILT_LATER = 'The task is built once this project\'s loop runs.';
/**
 * A usage limit holds the shaping; reads without a time. An OpenAI-compatible provider is named, as in `waiting_limit`,
 * since it has no "AI plan".
 */
const ideaLimit = (p: WordParams) => {
  const name = text(p.provider, '');
  return `The product manager shapes it when ${name && !PROVIDER_KINDS.includes(name) ? `${name}'s` : "the AI plan's"} usage limit resets${p.until ? ` at ${text(p.until, '')}` : ''}.${p.paused ? ` ${IDEA_BUILT_LATER}` : ''}`;
};
const ideaLimitTech = (p: WordParams) =>
  `(triage): provider limit${p.window ? ` (${text(p.window, '')})` : ''}${p.until ? ` until ${text(p.until, '')}` : ''}${p.provider ? ` · provider ${text(p.provider, '')}` : ''}${p.paused ? '; the loop is paused' : ''}`;
/** The limit on shaping while a loop is paused, as a person reads it. */
const ideaTomorrow = (p: WordParams) =>
  `While the loop is paused, the product manager shapes ideas at most ${count(p.max) === undefined ? 'a few times' : plural(count(p.max)!, 'time', 'times')} a day. This one is shaped tomorrow, or when the loop runs.`;

export const IDEAS_WORDS_1 = {
  // ---------- feedback and idea refusals (server/routes/feedback.ts) ----------
  // tech: none.  plain: max for the two limits.
  feedback_no_idea: { tech: () => 'idea refused: text is missing or empty', plain: () => 'Write what should be built or fixed, then press "Add" again. Nothing was saved.' },
  feedback_idea_too_long: { tech: (p) => `idea refused: text is longer than ${count(p.max) ?? 4000} characters`, plain: (p) => `This idea is too long. Keep it under ${count(p.max) ?? 4000} characters, or send it as several ideas. Nothing was saved.` },
  feedback_project_gone: { tech: () => 'idea refused: the named project is not in the database', plain: () => 'This project is not in VibMngr any more. Choose another one. Nothing was saved.' },
  feedback_no_verdict: { tech: () => 'feedback refused: verdict is not good or bad', plain: () => 'Choose Good or Bad, then press "Send" again. Nothing was saved.' },
  feedback_no_about: { tech: () => 'feedback refused: about.kind is not last, task or screen', plain: () => 'Choose what your feedback is about, then press "Send" again. Nothing was saved.' },
  feedback_no_task: { tech: () => 'feedback refused: about.id names no task', plain: () => 'That task is not there any more. Choose another one. Nothing was saved.' },
  feedback_no_task_picked: { tech: () => 'feedback refused: about.kind is task and about.id is missing', plain: () => 'No task was picked. Pick one, or choose something else under "About", then press "Send" again. Nothing was saved.' },
  feedback_no_pick: { tech: () => 'feedback refused: about.kind is screen and about.name is missing or empty', plain: () => 'Pick what you mean on the screen, then press "Send" again. Nothing was saved.' },
  feedback_name_too_long: { tech: () => 'feedback refused: about.name is longer than 200 characters', plain: () => 'What you picked has too long a name to save. Pick something smaller on the screen. Nothing was saved.' },
  feedback_note_not_text: { tech: () => 'feedback refused: note is not a string', plain: () => 'What you wrote under "Say more" could not be read. Type it again. Nothing was saved.' },
  feedback_note_too_long: { tech: (p) => `feedback refused: note is longer than ${count(p.max) ?? 1000} characters`, plain: (p) => `What you wrote under "Say more" is too long. Keep it under ${count(p.max) ?? 1000} characters. Nothing was saved.` },
  // A send from Idea or Feedback that had no answer within its time limit (web/src/lib/api.ts). tech: seconds.
  send_no_answer: { tech: (p) => `no answer to the send within the time limit of ${count(p.seconds) ?? 'some'} seconds; the server may have processed the request`, plain: () => 'VibMngr did not answer in time. It may still have arrived, so look before you send it again. Your words are kept.' },
  feedback_saved_good: { tech: () => 'feedback stored; a lesson was made from it (verdict good)', plain: () => 'Saved as a lesson: the team keeps doing this.' },
  feedback_saved_bad: { tech: () => 'feedback stored (verdict bad, outcome task); an idea was made from it and shaped into a task in triage', plain: () => 'Saved. The product manager turns it into a task or a rule, and tells you which.' },
  feedback_saved_bad_no_project: { tech: () => 'feedback stored (verdict bad, outcome null); it names no project, so an idea with no project was made from it (state new)', plain: () => 'Saved as an idea on Plan. Choose a project for it there and press "Shape it".' },
  idea_saved_shaping: { tech: (p) => `idea ${String(p.id ?? '')} saved and shaping as ${String(p.taskId ?? '')} (triage)`, plain: () => 'Saved. The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.' },
  idea_saved_no_project: { tech: (p) => `idea ${String(p.id ?? '')} saved with no project (state new)`, plain: () => 'Saved. It has no project yet: choose one on Plan, under Ideas, and press "Shape it".' },
} satisfies Record<string, Template>;

export const IDEAS_WORDS_2 = {
  idea_shaping: { tech: (p) => `idea ${String(p.id ?? '')} shaping as ${String(p.taskId ?? '')} (triage)`, plain: () => 'The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.' },
  // The same while nobody can shape it: the project's loop is not running. The loop's own reason follows as a second sentence.
  idea_saved_waiting: { tech: (p) => `idea ${String(p.id ?? '')} saved and waiting as ${String(p.taskId ?? '')} (triage): the loop is not running`, plain: () => 'Saved. The product manager shapes it once this project\'s loop is running.' },
  idea_shape_waiting: { tech: (p) => `idea ${String(p.id ?? '')} waiting as ${String(p.taskId ?? '')} (triage): the loop is not running`, plain: () => 'The product manager shapes it once this project\'s loop is running.' },
  // The loop runs but the project's computer is asleep. tech: id, taskId, since.  plain: machineName, since.
  idea_saved_away: {
    tech: (p) => `idea ${String(p.id ?? '')} saved and waiting as ${String(p.taskId ?? '')} (triage): machine asleep${since(p.since)}${p.paused ? '; the loop is paused' : ''}`,
    plain: (p) => `Saved. ${ideaAway(p)}`,
  },
  idea_shape_away: {
    tech: (p) => `idea ${String(p.id ?? '')} waiting as ${String(p.taskId ?? '')} (triage): machine asleep${since(p.since)}${p.paused ? '; the loop is paused' : ''}`,
    plain: (p) => ideaAway(p),
  },
  // The loop is paused: the idea is shaped all the same, and its task waits for the loop.
  idea_saved_paused: {
    tech: (p) => `idea ${String(p.id ?? '')} saved and shaping as ${String(p.taskId ?? '')} (triage): the loop is paused, so nothing is built`,
    plain: () => `Saved. The product manager is shaping it. ${IDEA_BUILT_LATER}`,
  },
  idea_shape_paused: {
    tech: (p) => `idea ${String(p.id ?? '')} shaping as ${String(p.taskId ?? '')} (triage): the loop is paused, so nothing is built`,
    plain: () => `The product manager is shaping it. ${IDEA_BUILT_LATER}`,
  },
  // The loop is paused and the day's shaping runs are used up, or older ideas will take the rest. tech and plain: max.
  idea_saved_tomorrow: {
    tech: (p) => `idea ${String(p.id ?? '')} saved and waiting as ${String(p.taskId ?? '')} (triage): the loop is paused and the limit of ${count(p.max) ?? 'its'} shaping runs in 24 hours is reached`,
    plain: (p) => `Saved. ${ideaTomorrow(p)}`,
  },
  idea_shape_tomorrow: {
    tech: (p) => `idea ${String(p.id ?? '')} waiting as ${String(p.taskId ?? '')} (triage): the loop is paused and the limit of ${count(p.max) ?? 'its'} shaping runs in 24 hours is reached`,
    plain: (p) => ideaTomorrow(p),
  },
  // A usage limit holds the shaping. tech: id, taskId, window, until, provider, paused.  plain: until, provider, paused.
  idea_saved_limit: {
    tech: (p) => `idea ${String(p.id ?? '')} saved and waiting as ${String(p.taskId ?? '')} ${ideaLimitTech(p)}`,
    plain: (p) => `Saved. ${ideaLimit(p)}`,
  },
  idea_shape_limit: {
    tech: (p) => `idea ${String(p.id ?? '')} waiting as ${String(p.taskId ?? '')} ${ideaLimitTech(p)}`,
    plain: (p) => ideaLimit(p),
  },
  idea_dropped: { tech: (p) => `idea ${String(p.id ?? '')} dropped`, plain: () => 'Idea dropped.' },
} satisfies Record<string, Template>;

/** The eleven reasons the idea and feedback routes refuse what was sent. */
export const FEEDBACK_REFUSAL_CODES = ['feedback_no_idea', 'feedback_idea_too_long', 'feedback_project_gone', 'feedback_no_verdict', 'feedback_no_about', 'feedback_no_task', 'feedback_no_task_picked', 'feedback_no_pick', 'feedback_name_too_long', 'feedback_note_not_text', 'feedback_note_too_long'] as const satisfies readonly (keyof typeof IDEAS_WORDS_1 | keyof typeof IDEAS_WORDS_2)[];
/** The answers for a sent or shaped idea whose project's loop is not running, or whose computer is away, or that a usage limit holds. */
export const IDEA_WAIT_CODES = ['idea_saved_waiting', 'idea_shape_waiting', 'idea_saved_away', 'idea_shape_away', 'idea_saved_paused', 'idea_shape_paused', 'idea_saved_tomorrow', 'idea_shape_tomorrow', 'idea_saved_limit', 'idea_shape_limit'] as const satisfies readonly (keyof typeof IDEAS_WORDS_1 | keyof typeof IDEAS_WORDS_2)[];
