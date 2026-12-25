// Wordings: a task: status, stop, start, hint, assignment, priority, risk, stuck.
import { boardColumnName } from './board.ts';
import { STUCK_STAGES } from './stuck.ts';
import type { Template, WordParams } from './words-parts.ts';
import { text, count, plural, lastedTech, lastedPlain, forPlain, attempt, who, project, taskPlace, sensitive } from './words-parts.ts';

/** " · attempt 2 · 14 min", each part only when it is known. */
const progressTech = (p: WordParams) => `${count(p.n) === undefined ? '' : ` · attempt ${count(p.n)}`}${lastedTech(p.minutes) ? ` · ${lastedTech(p.minutes)}` : ''}`;
const STAGE_NAMES: Record<string, string> = { prototype: 'Prototype', development: 'In development', maintained: 'Maintained' };
/** "the Maintained stage", or "the project's stage" when it is not one of the three. */
const theStage = (v: unknown) => { const s = text(v, ''); return Object.hasOwn(STAGE_NAMES, s) ? `the ${STAGE_NAMES[s]} stage` : 'the project\'s stage'; };
/** A working stage said as the Now board's column says it; any other stage is 'one stage'. */
function stuckStagePlain(stage: string): string {
  return (STUCK_STAGES as readonly string[]).includes(stage) ? (boardColumnName(stage) ?? 'one stage').toLowerCase() : 'one stage';
}

export const TASKS_WORDS_1 = {
  // tech: from (stage key), n (attempt, when one was running).  plain: from (stage key, shown by its plain name).
  task_stopped: {
    tech: (p) => `stopped by the owner while in stage ${text(p.from, 'unknown')}${count(p.n) === undefined ? '' : `; attempt ${count(p.n)} ended as stopped, not counted`}; held`,
    plain: (p) => {
      const from = taskPlace(text(p.from, ''));
      return from ? `You stopped this task. It was ${from} and is now on hold.` : 'You stopped this task. It is now on hold.';
    },
  },

  // The owner started a stopped task again (POST /api/tasks/:id/start): the line in its history. tech: none.  plain: none.
  task_started: {
    tech: () => 'started again by the owner: held -> ready, waiting for its turn; no attempt was changed',
    plain: () => 'You started this task again. It is waiting for its turn.',
  },
  // The same Start on a sample project that stands still (the reply's note and the history line). tech: none.  plain: none.
  task_started_sample: {
    tech: () => 'started again by the owner: held -> ready; sample project on a sample machine that takes no work',
    plain: () => 'You started this task again. No team works on this sample project, so it stays where it is.',
  },

  // ---------- what is happening to a task on the board (GET /api/now) ----------
  // tech: n, minutes.  plain: minutes.
  status_building: {
    tech: (p) => `building${progressTech(p)}`,
    plain: (p) => `Being built${forPlain(p)}.`,
  },
  status_tests: {
    tech: (p) => `tests running${progressTech(p)}`,
    plain: (p) => (forPlain(p) ? `The tests have been running${forPlain(p)}.` : 'The tests are running.'),
  },
  status_review: {
    tech: (p) => `in review${progressTech(p)}`,
    plain: (p) => `With the reviewer${forPlain(p)}.`,
  },
  status_triage: {
    tech: () => 'triage: the product manager is at work',
    plain: () => 'The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.',
  },
  status_merging: {
    tech: (p) => `merging${progressTech(p)}`,
    plain: (p) => `Being merged into the main line${forPlain(p)}.`,
  },
  // The board shows the time beside it. tech: sha.  plain: none.
  status_merged: {
    tech: (p) => `merged${p.sha ? ` ${text(p.sha, '').slice(0, 12)}` : ''}`,
    plain: () => 'Now part of the project.',
  },
  // A task nobody will build any more. tech: none.  plain: none.
  status_dropped: {
    tech: () => 'dropped',
    plain: () => 'This task was dropped. Nothing will be built for it.',
  },
  // Put after a wait's cause. tech: minutes.  plain: minutes.
  status_lasted: {
    tech: (p) => `for ${lastedTech(p.minutes) || 'an unknown time'}`,
    plain: (p) => `${lastedPlain(p.minutes) ? `For ${lastedPlain(p.minutes)}` : 'For some time'} so far.`,
  },
} satisfies Record<string, Template>;

export const TASKS_WORDS_2 = {
  // ---------- how careful the loop is with one change (tasks.risk_reasons, shared/risk.ts) ----------
  // tech: stage.  plain: stage.
  risk_stage_rules: {
    tech: (p) => `stage ${text(p.stage, 'unknown')}: no sensitive area touched, its own rules apply`,
    plain: (p) => `This change follows the usual rules of ${theStage(p.stage)}.`,
  },
  // tech: stage, effective, detail.  plain: effective, areas, count.
  risk_raised: {
    tech: (p) => `stage ${text(p.stage, 'unknown')} raised to ${text(p.effective, 'the next one')}; sensitive ${text(p.detail, 'area')}`,
    plain: (p) => `This change touches ${sensitive(p)}. It is handled with more care, by the rules of ${theStage(p.effective)}.`,
  },
  // tech: stage, detail.  plain: stage, areas, count.
  risk_already_highest: {
    tech: (p) => `stage ${text(p.stage, 'unknown')}: already the highest, not raised; sensitive ${text(p.detail, 'area')}`,
    plain: (p) => { const s = theStage(p.stage); return `This change touches ${sensitive(p)}. ${s[0]!.toUpperCase()}${s.slice(1)} is already the most careful, so its rules stay.`; },
  },

  // ---------- why a task is assigned to someone (tasks.assign_reason) ----------
  // tech: person, slot.  plain: person.
  assign_free: {
    tech: (p) => `assigned to ${text(p.person, 'an engineer')}: free slot, no overlapping task`,
    plain: (p) => `${who(p.role ?? p.person)} is free, and no other task touches the same files.`,
  },
  // tech: person, from, to, after.  plain: none.
  assign_escalated: {
    tech: (p) => `assigned to ${text(p.person, 'an engineer')} on ${text(p.to, 'a stronger model')}: failed ${count(p.after) ?? 2} times on ${text(p.from, 'the first model')}`,
    plain: (p) => `It failed ${count(p.after) === 1 ? 'once' : `${count(p.after) ?? 2} times`} with the first setting, so the lead moved it to a stronger one.`,
  },
  // tech: rule.  plain: label.
  assign_rule: {
    tech: (p) => `rule matched: ${text(p.rule, 'a rule')}`,
    plain: (p) => `Your rule decided this: ${text(p.label, 'it matched a rule you set')}.`,
  },
  assign_manual: {
    tech: (p) => `assigned by the owner to ${text(p.person, 'a person')}`,
    plain: () => 'You chose who does this.',
  },
  // Nobody has the task yet (the Now card's assignee line).
  assign_none: {
    tech: () => 'not assigned: no person chosen yet',
    plain: () => 'Not assigned yet.',
  },
  // The owner handed the task back to the lead (the note of the "Assigned to" answer).
  assign_auto: {
    tech: () => 'assignment handed back to the lead',
    plain: () => 'The lead will decide who does this when it is its turn.',
  },
  // The same on a sample project that stands still. tech: none.  plain: none.
  assign_auto_sample: {
    tech: () => 'assignment handed back to the lead; sample project on a sample machine that takes no work',
    plain: () => 'The task is back with the lead. No team works on this sample project, so nobody will be chosen.',
  },
  assign_owner: {
    tech: () => 'assigned to the owner: the loop leaves it alone',
    plain: () => 'You said you will do this yourself, so the loop leaves it alone.',
  },

  // ---------- why a task has its priority (tasks.priority_reason) ----------
  priority_critical: {
    tech: (p) => `critical${p.by ? `, set by ${text(p.by, '')}` : ''}`,
    plain: () => 'It is Critical, so it goes before everything else.',
  },
  priority_repair: {
    tech: () => 'repair task: runs before all others',
    plain: () => 'It repairs the main line, so it goes before everything else.',
  },
} satisfies Record<string, Template>;

export const TASKS_WORDS_3 = {
  // tech: goal.  plain: goalTitle.
  priority_goal: {
    tech: (p) => `serves goal ${text(p.goal, '?')}`,
    plain: (p) => p.goalTitle ? `It serves the goal "${text(p.goalTitle, '')}".` : 'It serves one of your goals.',
  },
  priority_pinned: {
    tech: () => 'queue_pin set by the owner',
    plain: () => 'You moved it to the top.',
  },
} satisfies Record<string, Template>;

export const TASKS_WORDS_4 = {
  // ---------- task detail and "Assigned to" refusals (server/routes/tasks.ts, task-assign.ts) ----------
  // tech: none.  plain: none.
  refusal_task_gone: { tech: () => 'task refused: no task has that id', plain: () => 'That task is not there any more. Go back to Now and pick another one.' },
  assign_task_ended: { tech: () => 'assign refused: the task stage is merged or dropped', plain: () => 'This task is already finished or dropped, so nobody can be given it. Nothing was changed.' },
  assign_person_elsewhere: { tech: () => "assign refused: the person is not working on the task's project", plain: () => "That person does not work on this task's project. Choose someone from this project. Nothing was changed." },
  assign_no_choice: { tech: () => 'assign refused: to is missing, empty, or names no person', plain: () => 'Choose who has this task: the lead, you, or a person from its project. Nothing was changed.' },
  // ---------- the owner's Stop on a task (server/routes/task-stop.ts); a task that is not there is refusal_task_gone ----------
  stop_task_ended: { tech: () => 'stop refused: the task stage is merged or dropped', plain: () => 'This task is already finished or dropped, so there is nothing to stop. Nothing was changed.' },
  stop_task_held: { tech: () => 'stop refused: the task is already held', plain: () => 'This task is already on hold, so there is nothing to stop. Nothing was changed.' },
  stop_task_shaping: { tech: () => 'stop refused: the task is in triage, nothing runs on it', plain: () => 'This task is still being shaped, so nothing is running on it. Change it or drop it instead. Nothing was changed.' },
  stop_task_merging: { tech: () => 'stop refused: the task stage is merging and its merge job is leased, so a push to the main line may be under way', plain: () => 'This task is being added to the project right now, so it cannot be stopped. It will be finished in a moment. Nothing was changed.' },
  // ---------- the owner's Start on a stopped task (server/routes/task-start.ts); a task that is not there is refusal_task_gone ----------
  start_task_not_stopped: { tech: () => "start refused: the task is not held for the owner's stop (it is not held, or it is held for a question)", plain: () => 'This task was not stopped by you, so there is nothing to start. If it is waiting for your answer, answer it instead. Nothing was changed.' },
  // ---------- "Give a hint" (server/routes/task-hint.ts) ----------
  hint_no_text: { tech: () => 'hint refused: text is missing, not text, or empty after trimming', plain: () => 'Write the hint first. Nothing was changed.' },
  hint_too_long: { tech: () => 'hint refused: text is longer than 1000 characters', plain: () => 'That hint is too long. Keep it under 1000 characters. Nothing was changed.' },
  hint_task_ended: { tech: () => 'hint refused: the task stage is merged or dropped', plain: () => 'This task is already finished or dropped, so a hint would never be read. Nothing was changed.' },
  hint_saved: { tech: () => 'hint saved on the task; read by the next attempt, not by one already running', plain: () => 'Hint saved. The next attempt at this task will read it. An attempt already at work does not see it.' },
  hint_saved_sample: { tech: () => 'hint saved on the task; sample project on a sample machine that takes no work', plain: () => 'Hint saved. No team works on this sample project, so no attempt will read it.' },
  hint_again: { tech: () => 'hint unchanged; the refused answers and failures before now no longer count, so triage is asked again', plain: () => 'This hint was already saved. The product manager will try to shape this task again.' },
  hint_same: { tech: () => 'hint unchanged: the task already holds this text', plain: () => 'This hint is already saved. The next attempt at this task will read it.' },
  hint_same_sample: { tech: () => 'hint unchanged: the task already holds this text; sample project on a sample machine that takes no work', plain: () => 'This hint is already saved. No team works on this sample project, so no attempt will read it.' },
  // A button on Now, or Undo, got no answer within the time limit. tech: seconds.  plain: none.
  action_no_answer: { tech: (p) => `no answer to the request within the time limit of ${count(p.seconds) ?? 'some'} seconds; the server may have processed the request`, plain: () => 'VibMngr did not answer in time. It may still have been done, so look before you do it again.' },
  // Said by the screen itself (web/src/screens/now/NowScreen.tsx): another change of the same card has no answer yet.
  hint_not_sent_busy: { tech: () => 'hint not sent: another change from this card is still waiting for its answer', plain: () => 'Another change is still on its way. Press Send again in a moment.' },
  // Said by the same screen for every other change that was not sent for that reason: a task's buttons and a question's answers.
  action_not_sent_busy: { tech: () => 'not sent: an earlier request of this screen has no answer yet', plain: () => 'Another change is still on its way, so this was not done. Try again in a moment.' },
  // What the same screen says once a question's answer or dismissal was taken. tech: choice.  plain: choice.
  question_answered: { tech: (p) => `question closed: the choice "${text(p.choice, 'unknown')}" was recorded as its answer`, plain: (p) => `Answered: ${text(p.choice, 'your choice')}.` },
  question_dismissed: { tech: () => 'question closed: recorded as dismissed, with no answer', plain: () => 'Question dismissed.' },
  // Said at the field of a "Needs you" card (web/src/screens/now/NeedsYou.tsx) when a press had no words to send. tech: cause.  plain: cause.
  answer_no_words: {
    tech: (p) => `${p.cause === 'send_back' ? 'send back' : 'answer'} not sent: the text is empty after trimming`,
    plain: (p) => (p.cause === 'send_back' ? 'Write what should be different first.' : 'Write your answer first.'),
  },
  // The line below the box of "Give a hint" (web/src/screens/now/Detail.tsx), near and over the limit. tech: n.  plain: n.
  hint_room: {
    tech: (p) => `hint length: ${plural(count(p.n) ?? 0, 'character', 'characters')} left after trimming`,
    plain: (p) => `You have ${plural(count(p.n) ?? 0, 'character', 'characters')} left.`,
  },
  hint_over: {
    tech: (p) => `hint length: ${plural(count(p.n) ?? 0, 'character', 'characters')} over the limit after trimming; sending is off`,
    plain: (p) => `That is ${plural(count(p.n) ?? 0, 'character', 'characters')} too long. Shorten it to send it.`,
  },
  // The line in a task's story when a build is sent the owner's hint (server/engine/apply.ts). tech: n.  plain: n (the attempt number).
  hint_read: {
    tech: (p) => `hint read: sent to the build of ${attempt(p.n).toLowerCase()} in the job payload`,
    plain: (p) => `Your hint was read before ${count(p.n) === undefined ? 'this attempt' : `attempt ${count(p.n)}`} started.`,
  },
  // The line in a task's story when a build started with the unfinished work of a cut-off attempt (server/engine/apply.ts). tech: n.  plain: none.
  work_resumed: {
    tech: (p) => `${attempt(p.n)} went on from the unfinished work kept from the attempt before it, on top of the main line`,
    plain: () => 'It goes on from where the last try was cut off.',
  },
  // The line in a task's story when a build was to go on from kept work and started from the beginning (server/engine/apply.ts).
  // tech: n, cause (BuildResult.clean_start).  plain: the same.
  work_not_used: {
    tech: (p) => p.cause === 'already_there'
      ? `${attempt(p.n)} started from the main line, which already holds everything in the unfinished work of the attempt before it`
      : `${attempt(p.n)} started from the main line without the unfinished work of the attempt before it: ${
        p.cause === 'conflict' ? 'merge conflict with the main line'
          : p.cause === 'nothing_kept' ? 'no kept ref of that work on this machine, or one older than it is kept for'
            : 'git could not put that work into the worktree (see the job log)'}`,
    plain: (p) => {
      const who = count(p.n) === undefined ? 'This attempt' : `Attempt ${count(p.n)}`;
      // Nothing was lost here, so no word of a new beginning.
      if (p.cause === 'already_there') return `${who} did not need the unfinished work of the last try, because the project already has all of it.`;
      return `${who} could not use the unfinished work of the last try${
        p.cause === 'conflict' ? ', because the project has changed in the same places since'
          : p.cause === 'nothing_kept' ? ', because it is not on this computer any more' : ''}. It started from the beginning.`;
    },
  },
} satisfies Record<string, Template>;

/** What the plain words say was failing, by failure code. Any other code adds nothing. */
const STUCK_FAILURE_PLAIN: Readonly<Record<string, string>> = {
  checks_failed: 'The tests did not pass.',
  build_failed: 'It ended without a usable change.',
  review_blocked: 'The reviewer found problems that must be fixed first.',
  guard_blocked: "It broke one of the project's rules for changes.",
  conflict: 'It clashed with newer work on the main line.',
  conflict_checks: 'The tests did not pass together with newer work on the main line.',
  conflict_taken_out: 'Its change had been taken back out of the project before.',
};

export const TASKS_WORDS_5 = {
  // The stuck detector's two verdicts (shared/stuck.ts). Neither is a wait: the task is not moving and will not move by itself.
  // tech: times, fail (a failure code).  plain: times, fail (a known code adds a sentence on what failed).
  stuck_same_failure: {
    tech: (p) => `stuck: same failure ${text(p.fail, 'unknown')} ${count(p.times) === undefined ? 'several' : Math.floor(count(p.times)!)} times in a row`,
    plain: (p) => {
      const fail = text(p.fail, '');
      const why = Object.hasOwn(STUCK_FAILURE_PLAIN, fail) ? ` ${STUCK_FAILURE_PLAIN[fail]}` : '';
      return `Stuck: it failed the same way ${count(p.times) === undefined ? 'several' : Math.floor(count(p.times)!)} times in a row.${why}`;
    },
  },
  // tech: stage, hours.  plain: stage (by the Now board's column names), hours (whole, floored).
  stuck_long_stage: {
    tech: (p) => `stuck: ${count(p.hours) === undefined ? 'many' : Math.max(0, Math.floor(count(p.hours)!))} h in ${text(p.stage, 'unknown stage')}`,
    plain: (p) => `Stuck: it has been in ${stuckStagePlain(text(p.stage, ''))} for ${count(p.hours) === undefined ? 'hours' : plural(Math.max(0, Math.floor(count(p.hours)!)), 'hour', 'hours')}.`,
  },
} satisfies Record<string, Template>;

/** The four reasons the task detail and "Assigned to" routes refuse. */
export const ASSIGN_REFUSAL_CODES = ['refusal_task_gone', 'assign_task_ended', 'assign_person_elsewhere', 'assign_no_choice'] as const satisfies readonly (keyof typeof TASKS_WORDS_1 | keyof typeof TASKS_WORDS_2 | keyof typeof TASKS_WORDS_3 | keyof typeof TASKS_WORDS_4 | keyof typeof TASKS_WORDS_5)[];
/** The four reasons the owner's Stop on a task refuses. */
export const STOP_REFUSAL_CODES = ['refusal_task_gone', 'stop_task_ended', 'stop_task_held', 'stop_task_shaping'] as const satisfies readonly (keyof typeof TASKS_WORDS_1 | keyof typeof TASKS_WORDS_2 | keyof typeof TASKS_WORDS_3 | keyof typeof TASKS_WORDS_4 | keyof typeof TASKS_WORDS_5)[];
/** The reason the owner's Stop refuses while the task's merge is being pushed (kept apart: the stop route test answers every code in STOP_REFUSAL_CODES). */
export const STOP_MERGING_REFUSAL_CODES = ['stop_task_merging'] as const satisfies readonly (keyof typeof TASKS_WORDS_1 | keyof typeof TASKS_WORDS_2 | keyof typeof TASKS_WORDS_3 | keyof typeof TASKS_WORDS_4 | keyof typeof TASKS_WORDS_5)[];
/** The two reasons the owner's Start on a stopped task refuses. */
export const START_REFUSAL_CODES = ['refusal_task_gone', 'start_task_not_stopped'] as const satisfies readonly (keyof typeof TASKS_WORDS_1 | keyof typeof TASKS_WORDS_2 | keyof typeof TASKS_WORDS_3 | keyof typeof TASKS_WORDS_4 | keyof typeof TASKS_WORDS_5)[];
/** The four reasons "Give a hint" refuses. */
export const HINT_REFUSAL_CODES = ['hint_no_text', 'hint_too_long', 'refusal_task_gone', 'hint_task_ended'] as const satisfies readonly (keyof typeof TASKS_WORDS_1 | keyof typeof TASKS_WORDS_2 | keyof typeof TASKS_WORDS_3 | keyof typeof TASKS_WORDS_4 | keyof typeof TASKS_WORDS_5)[];
