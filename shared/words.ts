// The two wordings of everything the system records as a failure, a wait, a reason or a status.
// `plain` is for Simple mode: no ids, commands, paths or model names. `tech` is for Advanced mode: exact.
// Every code has both, so a plain text always exists before any model improves it (AGENTS.md rule 2).
// Pure: no I/O. Times and counts arrive already formatted by the caller ("01:22", 3), so this file never reads a clock.
// A new code goes into its area's file (shared/words-*.ts), inside an object that is there already: this file only
// puts the table together, so it does not change for a new code.
import type { Words } from './api.ts';
import type { Template, WordParams } from './words-parts.ts';
import { ATTEMPTS_WORDS } from './words-attempts.ts';
import { WAITS_WORDS_1, WAITS_WORDS_2, WAITS_WORDS_3 } from './words-waits.ts';
import { SPLIT_WORDS_1, SPLIT_WORDS_2 } from './words-split.ts';
import { PROVIDERS_WORDS } from './words-providers.ts';
import { TASKS_WORDS_1, TASKS_WORDS_2, TASKS_WORDS_3, TASKS_WORDS_4, TASKS_WORDS_5 } from './words-tasks.ts';
import { PROJECTS_WORDS_1, PROJECTS_WORDS_2, PROJECTS_WORDS_3, PROJECTS_WORDS_4, PROJECTS_WORDS_5, PROJECTS_WORDS_6 } from './words-projects.ts';
import { MAIN_LINE_WORDS_1, MAIN_LINE_WORDS_2, MAIN_LINE_WORDS_3 } from './words-main-line.ts';
import { LOOPS_WORDS_1, LOOPS_WORDS_2, LOOPS_WORDS_3, LOOPS_WORDS_4 } from './words-loops.ts';
import { MACHINES_WORDS_1, MACHINES_WORDS_2 } from './words-machines.ts';
import { READ_WORDS } from './words-read.ts';
import { UNDO_WORDS_1, UNDO_WORDS_2, UNDO_WORDS_3 } from './words-undo.ts';
import { RULES_WORDS_1, RULES_WORDS_2 } from './words-rules.ts';
import { PLAN_WORDS_1, PLAN_WORDS_2, PLAN_WORDS_3, PLAN_WORDS_4 } from './words-plan.ts';
import { RUNNER_WORDS } from './words-runner.ts';
import { ACCESS_WORDS_1, ACCESS_WORDS_2 } from './words-access.ts';
import { IDEAS_WORDS_1, IDEAS_WORDS_2 } from './words-ideas.ts';
import { START_TALK_WORDS_1, START_TALK_WORDS_2 } from './words-start-talk.ts';
import { LOOKS_WORDS } from './words-looks.ts';
import { MOCK_WORDS } from './words-mock.ts';
import { PROMISES_WORDS } from './words-promises.ts';
import { LESSONS_WORDS } from './words-lessons.ts';

export type { WordParams } from './words-parts.ts';
export { ATTEMPT_FAILURE_CODES } from './words-attempts.ts';
export { SPLIT_CODES } from './words-split.ts';
export { PROVIDER_KEY_REFUSAL_CODES, PROVIDER_CONNECT_REFUSAL_CODES, PROVIDER_CHANGE_REFUSAL_CODES } from './words-providers.ts';
export { ASSIGN_REFUSAL_CODES, STOP_REFUSAL_CODES, STOP_MERGING_REFUSAL_CODES, START_REFUSAL_CODES, HINT_REFUSAL_CODES } from './words-tasks.ts';
export { QUESTION_REFUSAL_CODES, INSIGHTS_NOW_REFUSAL_CODES, PROJECT_REFUSAL_CODES } from './words-projects.ts';
export { RED_MAIN_CODES, BISECT_CODES } from './words-main-line.ts';
export { LOOP_REASON_CODES, LOOPS_REFUSAL_CODES, PROJECT_LOOP_REFUSAL_CODES } from './words-loops.ts';
export { MACHINE_REFUSAL_CODES } from './words-machines.ts';
export { UNDO_CODES, RESTORE_CODES } from './words-undo.ts';
export { PEOPLE_RULES_REFUSAL_CODES, RULE_NOTE_CODES, RULE_ROW_NOTE_CODES, RULES_FORM_REFUSAL_CODES, PRESET_REFUSAL_CODES } from './words-rules.ts';
export { PLAN_REFUSAL_CODES, PLAN_FORM_REFUSAL_CODES, PLAN_ITEM_REFUSAL_CODES, GOALS_CODES, FINDINGS_CODES } from './words-plan.ts';
export { RUNNER_REFUSAL_CODES, JOB_LOG_REFUSAL_CODES, RUNNER_PARSE_REFUSAL_CODES, RUNNER_ROUTE_REFUSAL_CODES, RUNNER_BODY_REFUSAL_CODES } from './words-runner.ts';
export { PREFS_REFUSAL_CODES, TOKEN_REFUSAL_CODES, TOKEN_MAKING_REFUSAL_CODES, TOKEN_LEVEL_REFUSAL_CODES, BACKUP_REFUSAL_CODES, COPY_BACK_REFUSAL_CODES, LOGIN_REFUSAL_CODES } from './words-access.ts';
export { FEEDBACK_REFUSAL_CODES, IDEA_WAIT_CODES } from './words-ideas.ts';
export { START_TALK_STOP_REFUSAL_CODES, START_TALK_CHANGE_REFUSAL_CODES } from './words-start-talk.ts';

const T = {
  ...ATTEMPTS_WORDS,
  ...WAITS_WORDS_1,
  ...SPLIT_WORDS_1,
  ...PROVIDERS_WORDS,
  ...SPLIT_WORDS_2,
  ...WAITS_WORDS_2,
  ...TASKS_WORDS_1,
  ...PROJECTS_WORDS_1,
  ...MAIN_LINE_WORDS_1,
  ...LOOPS_WORDS_1,
  ...WAITS_WORDS_3,
  ...LOOPS_WORDS_2,
  ...TASKS_WORDS_2,
  ...MAIN_LINE_WORDS_2,
  ...TASKS_WORDS_3,
  ...MACHINES_WORDS_1,
  ...READ_WORDS,
  ...UNDO_WORDS_1,
  ...RULES_WORDS_1,
  ...MACHINES_WORDS_2,
  ...UNDO_WORDS_2,
  ...PLAN_WORDS_1,
  ...UNDO_WORDS_3,
  ...RUNNER_WORDS,
  ...PROJECTS_WORDS_2,
  ...ACCESS_WORDS_1,
  ...PROJECTS_WORDS_3,
  ...ACCESS_WORDS_2,
  ...TASKS_WORDS_4,
  ...IDEAS_WORDS_1,
  ...LOOPS_WORDS_3,
  ...PROJECTS_WORDS_4,
  ...RULES_WORDS_2,
  ...PLAN_WORDS_2,
  ...IDEAS_WORDS_2,
  ...PLAN_WORDS_3,
  ...PROJECTS_WORDS_5,
  ...LOOPS_WORDS_4,
  ...PROJECTS_WORDS_6,
  ...MAIN_LINE_WORDS_3,
  ...TASKS_WORDS_5,
  ...START_TALK_WORDS_1,
  ...LOOKS_WORDS,
  ...MOCK_WORDS,
  ...PROMISES_WORDS,
  ...LESSONS_WORDS,
  ...START_TALK_WORDS_2,
  ...PLAN_WORDS_4,
} satisfies Record<string, Template>;

export type WordCode = keyof typeof T;
const TEMPLATES: Record<string, Template> = T;

/** Every code, in the order above. */
export const WORD_CODES = Object.keys(T) as WordCode[];

/** The codes that say why something waits: the same names as the waiting phases, plus asleep and held, plus the five that name their own reason. */
export const WAIT_CODES = ['waiting_start', 'waiting_tests', 'waiting_review', 'waiting_red', 'waiting_slot', 'ramp_growing', 'waiting_overlap', 'waiting_limit', 'waiting_deps', 'waiting_deps_owner', 'asleep', 'held', 'held_stopped', 'held_for_ok', 'waiting_pace', 'waiting_machine', 'waiting_reader', 'waiting_retry', 'waiting_retry_kept', 'waiting_pm', 'waiting_triage', 'triage_stopped', 'triage_machine_stopped', 'split_waiting', 'split_machine_stopped', 'waiting_reserve', 'waiting_own_limit', 'waiting_build_loop', 'waiting_sandbox'] as const satisfies readonly WordCode[];

export function isWordCode(code: string): code is WordCode { return Object.hasOwn(T, code); }

/** What to show for a code nobody wrote words for yet. Never an empty text, never a crash on a screen. */
const UNKNOWN_PLAIN = 'Something stopped this. Switch to Advanced mode to see exactly what happened.';

/**
 * The text for a recorded code, in both wordings. An unknown code (data from a newer version) still gets a plain
 * text, and its code as the technical one.
 */
export function words(code: string, params: WordParams = {}): Words & { code: string } {
  const t = isWordCode(code) ? TEMPLATES[code] : undefined;
  return t ? { code, tech: t.tech(params), plain: t.plain(params) } : { code, tech: code, plain: UNKNOWN_PLAIN };
}

/** The notes the Plan routes answer with when a goal is added, renamed or moved, a task goes to the top, or an idea is shaped or dropped. */
export const PLAN_NOTE_CODES = ['goal_added', 'goal_same_name', 'goal_renamed', 'goal_at_end', 'goal_moved', 'task_already_top', 'task_top', 'task_top_of_group', 'idea_shaping', 'idea_dropped', 'goal_finished', 'goal_dropped'] as const satisfies readonly WordCode[];

/** The reasons the Ask box and the loop settings routes refuse (a refused change carries the schema's own code, not one of these). */
export const ASK_SETTINGS_REFUSAL_CODES = ['ask_bad_question', 'loop_finish_hidden', 'loop_share_hidden'] as const satisfies readonly WordCode[];
