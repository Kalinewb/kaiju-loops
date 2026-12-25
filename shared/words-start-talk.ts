// Wordings: the start talk.
import type { Template } from './words-parts.ts';
import { count, jobGone, jobQueued } from './words-parts.ts';

const START_GONE = jobGone('start talk', 'your idea got no answer', {
  machine: 'The machine could not run the AI provider, so your idea got no answer. Try again.',
  lost: 'The machine stopped answering, so your idea got no answer. Try again.',
});
const START_QUEUED = jobQueued('start talk', 'Your idea is asked as soon as it, or another computer with an AI provider, is ready.', 'Your idea is next when one is free.');

export const START_TALK_WORDS_1 = {
  // ---------- start talk refusals (server/engine/roles/start.ts) ----------
  // tech: none.  plain: none. Nothing the model wrote is ever put in.
  start_unreadable: { tech: () => 'start talk answer refused: not an object with exactly the asked questions or summary', plain: () => 'The answer about your idea could not be read.' },
  start_questions: { tech: () => 'start talk answer refused: questions are missing, more than 3, or not one line each', plain: () => 'The questions about your idea were missing, too many or badly written, so they were not used.' },
  start_summary: { tech: () => 'start talk answer refused: the summary is missing or incomplete', plain: () => 'The summary of your idea was missing or incomplete, so it was not used.' },
  start_repeated: { tech: () => 'start talk answer refused: every question was already answered', plain: () => 'The questions were ones you had already answered, so they were not used.' },
} satisfies Record<string, Template>;

export const START_TALK_WORDS_2 = {
  // ---------- a round of the start talk that got no answer (server/engine/start-job.ts) ----------
  // tech: detail, window.  plain: until (the time of day the limit lifts). The error text is never in the plain wording.
  start_talk_failed: START_GONE.failed,
  start_talk_machine: START_GONE.machine,
  start_talk_lost: START_GONE.lost,
  start_talk_limit: START_GONE.limit,
  // ---------- why a queued round of the start talk has not been picked up (server/engine/start-job.ts) ----------
  // tech: machineName, since.  plain: machineName, since (the time of day the machine was last heard from).
  start_wait_machine: START_QUEUED.machine,
  // tech: machineName.  plain: machineName.
  start_wait_slots: START_QUEUED.slots,
  start_wait_pickup: START_QUEUED.pickup,
  // ---------- a message of the start talk that was refused (server/routes/project-start.ts) ----------
  // tech: max.  plain: max.
  start_talk_project_ready: { tech: () => 'start talk refused: the project setup is already finished', plain: () => 'This project is already set up, so there are no questions about starting it. Nothing was changed.' },
  start_talk_running: { tech: () => 'start talk refused: a round is already queued or running', plain: () => 'Your last message is still being answered. Wait for the reply, then send this. Nothing was changed.' },
  start_talk_no_question: { tech: () => 'start talk refused: answers were sent while no questions are open', plain: () => 'There are no questions waiting for an answer. Nothing was changed.' },
  start_talk_not_answered: { tech: () => 'start talk change refused: the question is not one that was answered', plain: () => 'That question has no answer to change. Nothing was changed.' },
  start_talk_no_retry: { tech: () => 'start talk refused: again was sent while the last round has not failed', plain: () => 'There is nothing to try again. Nothing was changed.' },
  start_talk_bad_request: { tech: () => 'start talk refused: the body is not exactly one of idea (text), answers (list of texts or { decide: true }), change (question and answer), again (true) or stop (true)', plain: () => 'That could not be read. Send your idea or your answers, or ask to try again. Nothing was changed.' },
  start_talk_not_waiting: { tech: () => 'start talk stop refused: the newest round is not queued', plain: () => 'This is no longer waiting, so it cannot be taken back. Nothing was changed.' },
  start_talk_idea_empty: { tech: () => 'start talk refused: idea is empty after trimming', plain: () => 'Say what you want to build first. Nothing was changed.' },
  start_talk_idea_long: {
    tech: (p) => `start talk refused: idea is longer than ${count(p.max) ?? 'the allowed'} characters`,
    plain: (p) => `Your idea is too long. ${count(p.max) === undefined ? 'Make it shorter.' : `Use at most ${count(p.max)} characters.`} Nothing was asked, and nothing was spent.`,
  },
  start_talk_answer_count: { tech: () => 'start talk refused: the number of answers is not the number of open questions', plain: () => 'Send one answer for each question. Nothing was changed.' },
  start_talk_answer_empty: { tech: () => 'start talk refused: an answer is empty after trimming', plain: () => 'Answer every question before you send. Nothing was changed.' },
  start_talk_answer_long: {
    tech: (p) => `start talk refused: an answer is longer than ${count(p.max) ?? 'the allowed'} characters`,
    plain: (p) => `One of your answers is too long. ${count(p.max) === undefined ? 'Make it shorter.' : `Use at most ${count(p.max)} characters.`} Nothing was changed.`,
  },
  start_talk_no_machine: { tech: () => 'start talk refused: no machine is ready or running', plain: () => 'No computer is connected right now, so your idea cannot be answered. Connect one or wake it, then send this again. Nothing was asked, and nothing was spent.' },
  start_talk_no_provider: { tech: () => 'start talk refused: the machine has no usable AI provider', plain: () => 'No AI provider is ready on your computer. Set one up, then send this again. Nothing was asked, and nothing was spent.' },
  // ---------- finishing the setup while a round of the start talk is still waiting (server/routes/projects.ts) ----------
  // plain: spent (an earlier round cost money, or did work that has no price).
  start_talk_not_asked: {
    tech: () => 'setup finished while a start talk round was queued: the round is not handed out',
    plain: (p) => `Your idea was not asked, because the setup was finished first. ${p.spent ? '' : 'Nothing was spent. '}To have it built, send it with "+ Idea".`,
  },
  start_talk_answers_not_sent: {
    tech: () => 'setup finished while a later start talk round was queued: the answers are not handed out',
    plain: () => 'Your last answers were not sent on, because the setup was finished first. To have your idea built, send it with "+ Idea".',
  },
  // ---------- using the summary of the start talk (server/routes/project-start.ts) ----------
  // tech: goals, added, kept, dropped, closed.  plain: goals (how many first steps stand open on Plan), kept (the owner's
  // own name stays), dropped (how many first steps of an earlier summary were taken off Plan; left out when none were),
  // closed (how many first steps were not added again because the owner had finished or dropped them; left out when none).
  start_talk_no_summary: { tech: () => 'start talk use refused: the talk has no summary', plain: () => 'There is no summary to use yet. Nothing was changed.' },
  start_talk_used: {
    tech: (p) => `start talk summary used: ${count(p.added) ?? 0} goals added for ${count(p.goals) ?? 0} first steps, name ${p.kept ? 'kept' : 'from the summary'}${count(p.dropped) ? `, ${count(p.dropped)} earlier first steps taken off` : ''}${count(p.closed) ? `, ${count(p.closed)} already closed first steps left out` : ''}`,
    plain: (p) => `The summary is filled in${count(p.goals) === 0 ? '' : `, and ${count(p.goals) === 1 ? 'its first step is a goal' : `its ${count(p.goals) === undefined ? '' : `${count(p.goals)} `}first steps are goals`} on Plan`}. Nothing was started.${p.kept ? ' The name you gave the project stays.' : ''}${count(p.dropped) ? ` ${count(p.dropped)} first step${count(p.dropped) === 1 ? '' : 's'} of the earlier summary ${count(p.dropped) === 1 ? 'was' : 'were'} taken off Plan.` : ''}${count(p.closed) ? ` ${count(p.closed)} first step${count(p.closed) === 1 ? '' : 's'} you had already finished or dropped ${count(p.closed) === 1 ? 'was' : 'were'} not added again.` : ''}`,
  },
  start_talk_used_same: { tech: () => 'start talk summary already used: no change', plain: () => 'The summary is already filled in, so nothing was changed.' },
} satisfies Record<string, Template>;

/** The reason taking back a waiting round of the start talk is refused. */
export const START_TALK_STOP_REFUSAL_CODES = ['start_talk_not_waiting'] as const satisfies readonly (keyof typeof START_TALK_WORDS_1 | keyof typeof START_TALK_WORDS_2)[];
/** The reason only a change of an earlier answer in the start talk is refused. */
export const START_TALK_CHANGE_REFUSAL_CODES = ['start_talk_not_answered'] as const satisfies readonly (keyof typeof START_TALK_WORDS_1 | keyof typeof START_TALK_WORDS_2)[];
