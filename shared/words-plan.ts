// Wordings: goals, plan items, tasks made from goals, findings.
import type { Template, WordParams } from './words-parts.ts';
import { text, count, plural, who, project } from './words-parts.ts';
import { tokenLevelTitle } from './token-levels.ts';

/** The count of dropped tasks, or 0 when none was given as a number. */
const droppedOf = (p: WordParams): number => (typeof p.dropped === 'number' && p.dropped >= 1 ? p.dropped : 0);

export const PLAN_WORDS_1 = {
  // The Plan's routes refused a change. Nothing was changed in any of these.
  plan_no_goal: { tech: () => 'plan refused: the goal does not exist or is no longer open', plain: () => 'This goal is no longer on the plan. Nothing was changed.' },
  plan_no_idea: { tech: () => 'plan refused: the idea does not exist', plain: () => 'This idea is no longer there. Nothing was changed.' },
  plan_idea_done: { tech: () => "plan refused: the idea's state is not new (already shaping, shaped or dropped)", plain: () => 'This idea was already shaped or dropped, so nothing was changed.' },
  plan_not_queued: { tech: () => 'plan refused: the task is not in stage ready in the queue order, so it cannot be pinned to the top', plain: () => 'Only a task that is waiting in the queue can be moved to the top. Nothing was changed.' },
  plan_needs_project: { tech: () => 'plan refused: the idea has no project, none was sent, and more than one project exists', plain: () => 'Choose which project this idea is for, then press "Shape it" again. Nothing was changed.' },
  plan_no_projects: { tech: () => 'plan refused: the idea has no project, none was sent, and no project exists', plain: () => 'Add a project first, then press "Shape it" again. Nothing was changed.' },
  plan_goal_in_use: { tech: () => 'plan refused: tasks reference the goal, so it cannot be deleted', plain: () => 'Tasks already serve this goal, so it was left on the plan. Nothing was changed.' },
  plan_work_started: { tech: () => 'plan refused: the task made from the idea has dependencies, jobs or history, so undoing the shaping would lose work', plain: () => 'Work has already started on this idea, so it was left as it is. Nothing was changed.' },
  plan_goal_no_title: { tech: () => 'goal refused: the title is empty', plain: () => 'Write what the goal is. Nothing was changed.' },
  plan_goal_title_long: { tech: (p) => `goal refused: the title is longer than ${count(p.limit) ?? 200} characters`, plain: (p) => `A goal can be at most ${count(p.limit) ?? 200} characters. Make it shorter. Nothing was changed.` },
  plan_bad_direction: { tech: () => 'goal move refused: "dir" was neither up nor down', plain: () => 'Choose whether the goal goes up or down. Nothing was changed.' },
} satisfies Record<string, Template>;

export const PLAN_WORDS_2 = {
  goal_added: { tech: (p) => `goal ${String(p.id ?? '')} added`, plain: () => 'Goal added.' },
  goal_same_name: { tech: (p) => `goal ${String(p.id ?? '')} already has that title`, plain: () => 'The goal already has that name.' },
  goal_renamed: { tech: (p) => `goal ${String(p.id ?? '')} renamed`, plain: () => 'Goal renamed.' },
  goal_finished: { tech: (p) => `goal ${String(p.id ?? '')} marked done`, plain: () => 'Goal marked done.' },
  goal_dropped: { tech: (p) => `goal ${String(p.id ?? '')} dropped`, plain: () => 'Goal dropped.' },
  goal_reopened: { tech: (p) => `goal ${String(p.id ?? '')} opened again`, plain: () => 'Goal opened again.' },
  goal_at_end: { tech: (p) => `goal ${String(p.id ?? '')} is already ${String(p.end ?? '')}`, plain: (p) => `This goal is already ${String(p.end ?? '')}.` },
  goal_moved: { tech: (p) => `goal ${String(p.id ?? '')} moved ${String(p.dir ?? '')}`, plain: (p) => `Goal moved ${String(p.dir ?? '')}.` },
  task_already_top: { tech: (p) => `${String(p.id ?? '')} already has the highest queue_pin`, plain: () => 'You already moved this one ahead. Repairs, Critical tasks, your goals and priority still come first.' },
  task_top: { tech: (p) => `${String(p.id ?? '')} queue_pin ${count(p.pin) ?? 0}: now first`, plain: () => 'It is now first in the queue.' },
  task_top_of_group: { tech: (p) => `${String(p.id ?? '')} queue_pin ${count(p.pin) ?? 0}: place ${count(p.place) ?? 0}, behind repair, critical, goal rank or priority`, plain: (p) => `It is now number ${count(p.place) ?? 0} in the queue. Repairs, Critical tasks, your goals and priority still come first.` },
} satisfies Record<string, Template>;

export const PLAN_WORDS_3 = {
  // ---------- the items of a project's plan (server/routes/plan-items.ts) ----------
  plan_item_gone: { tech: () => 'plan item refused: no plan item has this id', plain: () => 'This is not in the plan any more. Nothing was changed.' },
  plan_item_no_text: { tech: () => 'plan item refused: the text is missing or empty', plain: () => 'Write what it should say. Nothing was changed.' },
  plan_item_text_long: { tech: (p) => `plan item refused: the text is longer than ${count(p.limit) ?? 300} characters`, plain: (p) => `One line in the plan can be at most ${count(p.limit) ?? 300} characters. Make it shorter. Nothing was changed.` },
  plan_item_bad_kind: { tech: () => 'plan item refused: "kind" is not part, promise or not_included', plain: () => 'Choose whether this is something the app has, a promise, or something not included. Nothing was changed.' },
  plan_item_bad_slice: { tech: () => 'plan item refused: "slice" must be a whole number from 1; a part needs one, not_included takes none', plain: () => 'Say which part of the plan this belongs to: 1 for the first part, 2 for the next, and so on. A promise can also be for the whole app, and something that is not included belongs to no part. Nothing was changed.' },
  plan_items_full: { tech: (p) => `plan item refused: the project would hold more than ${count(p.limit) ?? 200} open items`, plain: (p) => `A project's plan holds at most ${count(p.limit) ?? 200} open items, and this would go over that. Drop some first. Nothing was changed.` },
  plan_item_bad_direction: { tech: () => 'plan item move refused: "dir" was neither up nor down', plain: () => 'Choose whether this goes up or down. Nothing was changed.' },
  plan_item_is_dropped: { tech: () => 'plan item move refused: the item is dropped', plain: () => 'This was dropped from the plan. Open it again before you move it. Nothing was changed.' },
  plan_item_drop_owner_only: { tech: () => 'plan item drop refused: needs a login or a full token (403)', plain: () => `Only you, or an access token for "${tokenLevelTitle('full')}", can drop something from the plan. Nothing was changed.` },
  plan_item_text_owner_only: { tech: () => 'plan item text change refused: needs a login or a full token (403)', plain: () => `Only you, or an access token for "${tokenLevelTitle('full')}", can change what the plan says. Nothing was changed.` },
  plan_item_keep_owner_only: { tech: () => 'plan item keep refused: needs a login or a full token (403)', plain: () => 'Only you, or a full access token, can decide to keep something that was suggested for dropping. Nothing was changed.' },
  plan_item_added: { tech: (p) => `plan item ${String(p.id ?? '')} added`, plain: () => 'Added to the plan.' },
  plan_item_changed: { tech: (p) => `plan item ${String(p.id ?? '')} changed`, plain: () => 'The plan is changed.' },
  plan_item_same: { tech: (p) => `plan item ${String(p.id ?? '')} already has that text and slice`, plain: () => 'It already reads like that.' },
  plan_item_moved: { tech: (p) => `plan item ${String(p.id ?? '')} moved ${String(p.dir ?? '')}`, plain: (p) => `Moved ${p.dir === 'down' ? 'down' : 'up'}.` },
  plan_item_at_end: { tech: (p) => `plan item ${String(p.id ?? '')} is already ${String(p.end ?? '')} in its group`, plain: (p) => `This is already the ${p.end === 'last' ? 'last' : 'first'} one.` },
  plan_item_dropped: { tech: (p) => `plan item ${String(p.id ?? '')} dropped`, plain: () => 'Dropped from the plan.' },
  plan_item_already_dropped: { tech: (p) => `plan item ${String(p.id ?? '')} is already dropped`, plain: () => 'This was already dropped.' },
  plan_item_opened: { tech: (p) => `plan item ${String(p.id ?? '')} opened again`, plain: () => 'Back in the plan.' },
  plan_item_kept: { tech: (p) => `plan item ${String(p.id ?? '')} kept: suggestion to drop cleared`, plain: () => 'Kept in the plan.' },
  plan_item_no_suggestion: { tech: (p) => `plan item ${String(p.id ?? '')} has no suggestion to drop`, plain: () => 'Nobody suggested dropping this.' },
  plan_item_already_open: { tech: (p) => `plan item ${String(p.id ?? '')} is already open`, plain: () => 'This is already open.' },
} satisfies Record<string, Template>;

/** What the planning is from: the goals, or, with `from: 'plan'`, the plan of a project that has no open goal. */
const planned = (p: WordParams) => (p.from === 'plan' ? 'plan' : 'goals');
/** What the owner can change to have the product manager asked again. */
const changed = (p: WordParams) => (p.from === 'plan' ? 'your plan' : 'your goals or your plan');

/** Whether both figures of a count of merged tasks were given. */
const counted = (p: WordParams) => count(p.merged) !== undefined && count(p.total) !== undefined;

export const PLAN_WORDS_4 = {
  // ---------- tasks planned from the goals (server/engine/roles/goals.ts) ----------
  // tech: n, left_out, detail, from.  plain: n (how many tasks were made), from. Nothing the model wrote is repeated.
  pm_goals_made: {
    tech: (p) => `${planned(p)} answer: ${count(p.n) ?? 0} task(s) made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `The product manager planned ${count(p.n) === undefined ? 'new tasks' : plural(count(p.n)!, 'new task', 'new tasks')} from your ${planned(p)}.`,
  },
  pm_goals_none: {
    tech: (p) => `${planned(p)} answer: no task made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `The product manager looked at your ${planned(p)} and found nothing new to add for now.`,
  },
  pm_goals_refused: {
    tech: (p) => `${planned(p)} answer refused: ${text(p.detail, 'no reason given')}`,
    plain: (p) => `The product manager looked at your ${planned(p)}, but the answer could not be used, so no task was added. It is asked again when you change ${changed(p)}, when a task is merged, or after a day.`,
  },
  // Written by goals-job.ts when so many tasks could not be sorted that planning is held. tech and plain: n, from.
  pm_goals_unsorted: {
    tech: (p) => `planning from the ${planned(p)} held: the product manager has given up on ${count(p.n) ?? 'several'} task(s) in triage`,
    plain: (p) => `Planning from your ${planned(p)} waits, because ${count(p.n) === undefined ? 'several tasks' : plural(count(p.n)!, 'task', 'tasks')} could not be sorted. On one of them, press "Give a hint", or choose "Me" under "Assigned to" to keep it yourself, and the planning goes on.`,
  },
  // Written by goals-job.ts when runs keep failing. tech: n, detail, from.  plain: n (the failures in a row), from.
  pm_goals_failed: {
    tech: (p) => `planning from the ${planned(p)} failed ${count(p.n) ?? 'several'} time(s) in a row, resting: ${text(p.detail, 'no detail given')}`,
    plain: (p) => `Planning from ${p.from === 'plan' ? 'your plan' : 'the goals'} failed ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} in a row, so it rests. It is tried again when you change ${changed(p)}, when a task is merged, or after a day.`,
  },
  // How far a goal or an open part of the plan has got, from its tasks. tech and plain: merged, total.
  tasks_progress: {
    tech: (p) => (counted(p) ? `${count(p.merged)}/${count(p.total)} tasks merged` : 'tasks merged: not counted'),
    plain: (p) => (counted(p) ? `${count(p.merged)} of ${plural(count(p.total)!, 'task', 'tasks')} merged` : 'Some of its tasks are merged.'),
  },
  // An open part whose tasks are all merged. tech and plain: merged, total.
  plan_part_all_merged: {
    tech: (p) => `${counted(p) ? `${count(p.merged)}/${count(p.total)}` : 'all'} tasks merged. Marked done once the product manager finds nothing missing`,
    plain: (p) => `${counted(p) ? `${count(p.merged)} of ${plural(count(p.total)!, 'task', 'tasks')} merged` : 'All of its tasks are merged'}. It is marked done once the product manager finds nothing missing.`,
  },
  // A part of the plan marked done: some of its linked tasks are merged and none is unfinished. tech: id, dropped.
  // plain: part (the owner's plan line), dropped (how many linked tasks were dropped, so never built; said only from 1 up).
  pm_part_done: {
    tech: (p) => `plan item ${String(p.id ?? '')} marked done: its linked tasks are merged and none is unfinished${droppedOf(p)
      ? `; ${plural(droppedOf(p), 'linked task was', 'linked tasks were')} dropped` : ''}`,
    plain: (p) => `A part of your plan is done${text(p.part, '') ? `: "${text(p.part, '')}"` : ''}. The work planned for it has been merged${droppedOf(p)
      ? `, except ${plural(droppedOf(p), 'task that was', 'tasks that were')} dropped and never built. If something is missing, press "Add to the plan" on Plan.` : '.'}`,
  },
  // A part named as finished and kept open only because its text changed while the job ran. tech: id.  plain: part.
  pm_part_changed: {
    tech: (p) => `plan item ${text(p.id, '(unknown)')} not marked done: its text differs from the one in the job`,
    plain: (p) => `A part of your plan was changed while the product manager was looking at it${text(p.part, '') ? `: "${text(p.part, '')}"` : ''}. It stays open and is looked at again.`,
  },
  // A done part opened again, as a task of it was taken back out (server/engine/bisect-finish.ts). tech: id, task.  plain: part.
  plan_part_reopened: {
    tech: (p) => `plan item ${text(p.id, '(unknown)')} opened again: task ${text(p.task, '(unknown)')} was taken back out of the main line`,
    plain: (p) => `A part of your plan is open again${text(p.part, '') ? `: "${text(p.part, '')}"` : ''}. Work for it was taken back out, because the tests failed afterwards.`,
  },
  // ---------- the part of the plan a task builds, on its card (server/routes/tasks.ts) ----------
  // tech: id, slice, text.  plain: text (the owner's plan line).
  task_plan_part: {
    tech: (p) => `builds plan item ${text(p.id, '(unknown)')}, part ${count(p.slice) ?? '?'} of the plan${text(p.text, '') ? `: "${text(p.text, '')}"` : ''}`,
    plain: (p) => `This builds a part of your plan${text(p.text, '') ? `: "${text(p.text, '')}"` : ''}.`,
  },
  task_plan_part_dropped: {
    tech: (p) => `planned for plan item ${text(p.id, '(unknown)')}, part ${count(p.slice) ?? '?'} of the plan, dropped since${text(p.text, '') ? `: "${text(p.text, '')}"` : ''}`,
    plain: (p) => `This was planned for ${text(p.text, '') ? `"${text(p.text, '')}"` : 'a part of your plan'}, which was dropped from the plan.`,
  },
  // ---------- what the people who look around report (server/engine/roles/findings.ts) ----------
  // tech: n, left_out, detail.  plain: who (the person's name), n. Nothing the model wrote is repeated.
  findings_tasks: {
    tech: (p) => `findings answer: ${count(p.n) ?? 0} task(s) made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `${who(p.who, 'A team member')} had a look and added ${count(p.n) === undefined ? 'new tasks' : plural(count(p.n)!, 'new task', 'new tasks')}.`,
  },
  findings_ideas: {
    tech: (p) => `findings answer: ${count(p.n) ?? 0} idea(s) made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `${who(p.who, 'A team member')} had a look and added ${count(p.n) === undefined ? 'new ideas' : plural(count(p.n)!, 'new idea', 'new ideas')}.`,
  },
  findings_none: {
    tech: (p) => `findings answer: nothing made, ${count(p.left_out) ?? 0} left out`,
    plain: (p) => `${who(p.who, 'A team member')} had a look and found nothing new to report.`,
  },
  findings_refused: {
    tech: (p) => `findings answer refused: ${text(p.detail, 'no reason given')}`,
    plain: (p) => `${who(p.who, 'A team member')} had a look, but the answer could not be used, so nothing was added.`,
  },
  findings_work_started: {
    tech: () => 'undo refused: the task made from a finding has dependencies, jobs or history, so removing it would lose work',
    plain: () => 'Work has already started on this task, so it was left as it is. Nothing was changed.',
  },
} satisfies Record<string, Template>;

/** The eight reasons the Plan's routes refuse a change. */
export const PLAN_REFUSAL_CODES = ['plan_no_goal', 'plan_no_idea', 'plan_idea_done', 'plan_not_queued', 'plan_needs_project', 'plan_no_projects', 'plan_goal_in_use', 'plan_work_started'] as const satisfies readonly (keyof typeof PLAN_WORDS_1 | keyof typeof PLAN_WORDS_2 | keyof typeof PLAN_WORDS_3 | keyof typeof PLAN_WORDS_4)[];
/** The refusals of the goal form, the sort direction and the Undo of a made task. */
export const PLAN_FORM_REFUSAL_CODES = ['plan_goal_no_title', 'plan_goal_title_long', 'plan_bad_direction'] as const satisfies readonly (keyof typeof PLAN_WORDS_1 | keyof typeof PLAN_WORDS_2 | keyof typeof PLAN_WORDS_3 | keyof typeof PLAN_WORDS_4)[];
/** The reasons the plan item routes refuse a change. */
export const PLAN_ITEM_REFUSAL_CODES = ['plan_item_gone', 'plan_item_no_text', 'plan_item_text_long', 'plan_item_bad_kind', 'plan_item_bad_slice', 'plan_items_full', 'plan_item_bad_direction', 'plan_item_is_dropped', 'plan_item_drop_owner_only', 'plan_item_text_owner_only', 'plan_item_keep_owner_only'] as const satisfies readonly (keyof typeof PLAN_WORDS_1 | keyof typeof PLAN_WORDS_2 | keyof typeof PLAN_WORDS_3 | keyof typeof PLAN_WORDS_4)[];
/** The three things an answer about the goals can come to. */
export const GOALS_CODES = ['pm_goals_made', 'pm_goals_none', 'pm_goals_refused'] as const satisfies readonly (keyof typeof PLAN_WORDS_1 | keyof typeof PLAN_WORDS_2 | keyof typeof PLAN_WORDS_3 | keyof typeof PLAN_WORDS_4)[];
/** What an answer of a person who looks around can come to, and why its Undo can be refused. */
export const FINDINGS_CODES = ['findings_tasks', 'findings_ideas', 'findings_none', 'findings_refused', 'findings_work_started'] as const satisfies readonly (keyof typeof PLAN_WORDS_1 | keyof typeof PLAN_WORDS_2 | keyof typeof PLAN_WORDS_3 | keyof typeof PLAN_WORDS_4)[];
