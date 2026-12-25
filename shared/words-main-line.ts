// Wordings: the red and green main line, and the bisect.
import type { Template } from './words-parts.ts';
import { text, count, plural, lastedTech, forPlain, project, since } from './words-parts.ts';

/**
 * What the red line of a Maintained project says about the search for the change that broke it, by the `search` value
 * (bisectStanding in server/engine/bisect-job.ts). Without one, or with 'on', it is looked for.
 */
const SEARCH_OVER: Record<string, { tech: string; plain: string }> = {
  stopped: { tech: 'no bisect while no loop that takes tasks is running', plain: 'The change that broke it is not looked for while the loop is stopped.' },
  given_up: { tech: 'bisect given up after 3 searches without an answer', plain: 'VibMngr could not find the change that broke it and has stopped looking.' },
  given_up_found: { tech: 'bisect given up after 3 searches: a culprit was found, its revert was not finished', plain: 'VibMngr found the change that broke it but could not finish taking it back out in three tries, and has stopped trying.' },
  no_command: { tech: 'no bisect: no test command is known', plain: 'VibMngr cannot look for the change that broke it, because it knows no test command to run.' },
  ended: { tech: 'bisect ended with an answer', plain: 'The search for the change that broke it has ended. The project\'s history says what it found.' },
};
const searchOver = (search: unknown) => SEARCH_OVER[String(search)];

export const MAIN_LINE_WORDS_1 = {
  // ---------- the red main line (projects.red) ----------
  // tech: since, failing, checks, repair.  plain: project, since, failing, repair. repair is 'merged' when a repair
  // merged that the run which found the failure did not test, and 'none' when no repair is open or waiting for that
  // test; without it one is being built. search (red_main_maintained and red_main_why): see SEARCH_OVER.
  // idle (all three red_main_ lines): no loop that takes tasks is running; in development repair may then be 'waits', for
  // an open repair that nobody is building.
  red_main_prototype: {
    tech: (p) => `main line red${since(p.since)}${count(p.failing) === undefined ? '' : ` · ${count(p.failing)} check(s) fail`}${p.checks ? `: ${text(p.checks, '')}` : ''} · ${p.idle ? 'stage prototype: holds nothing back · no loop that takes tasks is running' : 'stage prototype: work continues'}`,
    plain: (p) => `${project(p.project)}: the tests fail on its main line${since(p.since)}. ${p.idle ? 'Nothing new is started while the loop is not running. When it runs, work goes on' : 'Work goes on'}, because this project is only a prototype.`,
  },
  red_main_development: {
    tech: (p) => `main line red${since(p.since)}${count(p.failing) === undefined ? '' : ` · ${count(p.failing)} check(s) fail`}${p.checks ? `: ${text(p.checks, '')}` : ''} · only Critical and repair tasks run${p.repair === 'merged' ? ' · a repair merged during the run, the next run decides' : p.repair === 'none' ? ' · no open repair task' : ''}${p.idle ? ' · no loop that takes tasks is running' : ''}`,
    plain: (p) => `${project(p.project)}: the tests fail on its main line${since(p.since)}.${count(p.failing) === undefined ? '' : ` ${plural(count(p.failing)!, 'check fails', 'checks fail')}.`} ${p.idle ? 'Nothing new is started while the loop is not running. When it runs, only Critical tasks run until the tests pass' : 'Only Critical tasks run until it works again'}; ${p.repair === 'merged' ? 'a repair has just been merged and the next test run checks it' : p.repair === 'none' ? 'no repair is being built yet' : p.repair === 'waits' ? 'the repair starts then' : 'a repair is being built'}.`,
  },
  red_main_maintained: {
    tech: (p) => `main line red${since(p.since)}${count(p.failing) === undefined ? '' : ` · ${count(p.failing)} check(s) fail`}${p.checks ? `: ${text(p.checks, '')}` : ''} · ${p.idle ? 'only Critical and repair tasks start once a loop runs' : 'new tasks wait except Critical and repair tasks'} · changes already being built may merge${p.idle ? ' · no loop that takes tasks is running' : ''} · ${searchOver(p.search)?.tech ?? 'the culprit is reverted if it can be found'}`,
    plain: (p) => `${project(p.project)}: the tests fail on its main line${since(p.since)}. ${p.idle ? 'Nothing new is started while the loop is not running. When it runs, only Critical tasks and repairs start' : 'New tasks wait, except Critical ones and repairs'}. Changes already being built can still be merged. ${searchOver(p.search)?.plain ?? 'The change that broke it is looked for, and taken out when it can be found.'}`,
  },

  // Behind "Why?" on the red line. tech: minutes, other.  plain: minutes, otherTitle, stage. A maintained project gets
  // no repair task from the test run, so with none it says what happens instead.
  red_main_why: {
    tech: (p) => `red for ${lastedTech(p.minutes) || 'an unknown time'} · ${p.other ? `repair ${text(p.other, '')}` : `no open repair task${searchOver(p.search) ? ` · ${searchOver(p.search)!.tech}` : ''}`}`,
    plain: (p) => `The tests on the main line have been failing${forPlain(p)}. ${p.otherTitle ? `The task "${text(p.otherTitle, '')}" is there to repair it.` : p.stage === 'maintained' ? searchOver(p.search)?.plain ?? 'The change that broke it is looked for, and taken out when it can be found.' : 'There is no task to repair it yet.'}`,
  },
} satisfies Record<string, Template>;

export const MAIN_LINE_WORDS_2 = {
  // ---------- what the whole-suite run on the main line recorded (events and the repair task's body) ----------
  // tech: since (already formatted, optional), detail (batch_not_run).  plain: project (a name a person gave), nothing else.
  green_main: {
    tech: (p) => `main line green again · was red${since(p.since)}`,
    plain: (p) => `${project(p.project)}: the tests pass again on its main line. Work goes on as usual.`,
  },
  // The line in a task's own history when the main line turned green and ended its red wait. plain: project.
  red_wait_ended: {
    tech: () => 'red-line wait ended: the full test run on the main line is green, waiting_red released to waiting_start',
    plain: (p) => `${project(p.project)}: the tests pass again on its main line, so this task can start.`,
  },
  // The line in a task's own history when it starts waiting for the red main line. plain: project.
  red_wait_started: {
    tech: () => 'red-line wait started: the full test run on the main line is red, the task is held in waiting_red (only Critical and repair tasks start)',
    plain: (p) => `${project(p.project)}: the tests fail on its main line, so only Critical and repair tasks start until they pass again. This task waits.`,
  },
  // The run could not be run. detail is what the machine said, or its error: for the technical words only.
  batch_not_run: {
    tech: (p) => `full test run on the main line not run: ${text(p.detail, 'no reason given')}`,
    plain: (p) => `${project(p.project)}: the full test run on the main line could not be run, so it says nothing about the code. It is tried again every 30 minutes.`,
  },
  // Runs in a row during which the machine stopped answering: the count and the rest are LOST_RUNS_IN_ROW and
  // NOT_RUN_REST_MS in server/engine/batch.ts.
  batch_lost_often: {
    tech: () => 'full test run on the main line lost 3 times in a row: the machine stopped answering during each of them',
    plain: (p) => `${project(p.project)}: the computer stopped answering during the full test run on the main line, 3 times in a row. It is tried again every 30 minutes.`,
  },
  // Now's line while the full test run stands still (suiteStandingStill in server/engine/batch.ts). since (already
  // formatted), cause ('lost': runs were only lost; 'both': some were lost and some could not run).  plain: project, since.
  suite_standing_still: {
    tech: (p) => `main line not tested${since(p.since)}: ${p.cause === 'lost' ? 'the machine stopped answering during the full test runs' : p.cause === 'both' ? 'the full test run could not be run, or the machine stopped answering during it' : 'the full test run could not be run'}`,
    plain: (p) => `${project(p.project)}: the full test run on the main line has not worked${since(p.since)}, so nobody knows whether everything still works together.`,
  },
  // Behind that line when no rest is on (suiteRunState in server/engine/batch.ts). tech, plain: going (a run is open).
  // plain: project.
  suite_next_try: {
    tech: (p) => p.going ? 'a full test run on the main line is open' : 'the next full test run on the main line is due, without a rest',
    plain: (p) => `${project(p.project)}: the last full test runs gave no result, which says nothing about the code. ${p.going ? 'The tests are being tried again now.' : 'The next try starts as soon as the computer has room for it.'}`,
  },
  // Behind that line when the project has no whole-suite commands (takeBatch passes over it). plain: project.
  suite_no_command: {
    tech: () => 'check_config has no `full` commands, so no run is made',
    plain: (p) => `${project(p.project)}: there are no whole-project checks any more, so the tests cannot be tried again. Add them on the Checks and approvals page under "How it is tested", in the mode "Advanced".`,
  },
  repair_task: {
    tech: () => 'repair: the full test run on the main line failed; this task\'s checks are the failing commands',
    plain: () => 'The tests fail on the main line. Find what broke them and make them pass again.',
  },
  red_repair_merged: {
    tech: () => 'red, no repair task: a repair merged after this run began, so the next run decides (one defect, one task)',
    plain: () => 'The tests still fail on the main line, but a repair was added while they ran, so the next run decides. Nothing needs you yet.',
  },
  red_repair_open: {
    tech: () => 'red, no new repair task: one repair task is already open',
    plain: () => 'The tests still fail on the main line. A repair is already being worked on, so no second one was added.',
  },
} satisfies Record<string, Template>;

export const MAIN_LINE_WORDS_3 = {
  // ---------- how a bisect of a red main line ends (runner/bisect.ts) ----------
  // tech: detail.  plain: none.
  no_green: { tech: (p) => text(p.detail, 'no_green'), plain: () => 'There is no earlier point where all tests passed, so the change that broke them cannot be found automatically. Nothing was taken back out.' },
  moved_by_hand: { tech: (p) => text(p.detail, 'moved_by_hand'), plain: () => 'The main line was changed outside the team since the tests last passed, so the change that broke them cannot be found safely. Nothing was taken back out.' },
  flaky: { tech: (p) => text(p.detail, 'flaky'), plain: () => 'The tests failed and then passed on the same work, so they are not reliable. No task is blamed and nothing was taken back out.' },
  could_not_run: { tech: (p) => text(p.detail, 'could_not_run'), plain: () => 'The tests could not be run, so no task is blamed and nothing was taken back out.' },
  outside_code: { tech: (p) => text(p.detail, 'outside_code'), plain: () => 'The tests now fail even on work that passed before, so the cause is outside the project\'s code, such as a tool or the computer. Nothing was taken back out.' },
  several_suspects: { tech: (p) => text(p.detail, 'several_suspects'), plain: () => 'More than one task could have broken the tests, so none was taken back out by guesswork.' },
  not_a_task: { tech: (p) => text(p.detail, 'not_a_task'), plain: () => 'The tests broke with a change to the main line that no task made. Nothing was taken back out.' },
  culprit_found: { tech: (p) => text(p.detail, 'culprit_found'), plain: () => 'Found the task whose change broke the tests.' },
  reverted: { tech: (p) => text(p.detail, 'reverted'), plain: () => 'The change that broke the tests was taken back out of the main line. Its task needs to be done again.' },
  revert_conflict: { tech: (p) => text(p.detail, 'revert_conflict'), plain: () => 'The change that broke the tests could not be taken back out cleanly, because later work builds on it. The main line was left as it is and needs a repair.' },
  already_gone: { tech: (p) => text(p.detail, 'already_gone'), plain: () => 'The change that broke the tests is no longer on the main line, so there was nothing to take back out.' },
  main_rewritten: { tech: (p) => text(p.detail, 'main_rewritten'), plain: () => 'The main line was rewritten while the tests were being checked, so nothing was taken back out.' },
  push_failed: { tech: (p) => text(p.detail, 'push_failed'), plain: () => 'The change that broke the tests could not be taken back out, because the main line did not accept the update. It is still there.' },
  // plain: last (no further search follows).
  revert_unknown: {
    tech: (p) => text(p.detail, 'revert_unknown'),
    plain: (p) => `The connection was lost while the change that broke the tests was being taken back out, so VibMngr does not know yet whether that worked. ${p.last ? 'It has stopped looking. Look at the main line to see whether the change is still there.' : 'It looks again.'}`,
  },
  error: { tech: (p) => text(p.detail, 'error'), plain: () => 'Something on the computer went wrong while looking for the change that broke the tests. Nothing was taken back out.' },
  // tech, plain: found (a task is on record as what broke the main line).
  bisect_given_up: {
    tech: (p) => p.found ? 'red main line: a culprit was found, but 3 searches of this commit did not finish its revert, no more jobs are made' : 'red main line: the searches of this commit were lost, failed or could not run 3 times, no more jobs are made',
    plain: (p) => p.found ? 'The main line is red. VibMngr found the change that broke it but could not finish taking it back out in three tries, and has stopped trying. Look at the main line to see whether the change is still there.'
      : 'The main line is red. VibMngr tried three times to find the change that broke it and could not, so it has stopped trying. You can look at the machine that runs the work.',
  },
  // tech, plain: next (the time of day the rest is over, HH:MM).
  bisect_again: {
    tech: (p) => `red main line: no answer from the bisect, the next job is made ${p.next ? `at ${p.next}` : 'after a rest'}`,
    plain: (p) => `The main line is still red. The search for the change that broke it gave no answer, so VibMngr looks again ${p.next ? `at ${p.next}` : 'later'}.`,
  },
  // tech: n (which of the 3 searches of this commit this is).
  bisect_looking: {
    tech: (p) => `red main line: a further bisect job has started${p.n ? `, number ${p.n} of 3` : ''}`,
    plain: () => 'VibMngr is looking again for the change that broke the main line.',
  },
  // tech, plain: why ('stopped': no loop takes tasks; 'stage': the project is not Maintained; 'testing': a full test run is going).
  bisect_waits: {
    tech: (p) => `red main line: no bisect job is made ${p.why === 'stopped' ? 'while no loop that takes tasks is running' : p.why === 'stage' ? 'while the project\'s stage is not maintained' : p.why === 'testing' ? 'while a full test run is going' : 'for now'}`,
    plain: (p) => p.why === 'stopped' ? 'The main line is still red. VibMngr does not look for the change that broke it while the loop is stopped. It goes on when you start the loop.'
      : p.why === 'stage' ? 'The main line is still red. VibMngr looks for the change that broke it only while the project is in the stage Maintained, so it is not looking now.'
      : p.why === 'testing' ? 'The main line is still red. VibMngr looks for the change that broke it after the full test run that is going now.'
      : 'The main line is still red. The search for the change that broke it waits.',
  },
  bisect_no_command: { tech: () => 'red main line: the red run names no failing command and the project has no whole-suite commands, so no bisect job is made', plain: () => 'The main line is red, but VibMngr does not know which tests to run to find the change that broke it, so it is not looking. Add the whole-suite checks in the project\'s settings.' },
} satisfies Record<string, Template>;

export const RED_MAIN_CODES = ['red_main_prototype', 'red_main_development', 'red_main_maintained'] as const satisfies readonly (keyof typeof MAIN_LINE_WORDS_1 | keyof typeof MAIN_LINE_WORDS_2 | keyof typeof MAIN_LINE_WORDS_3)[];
export const BISECT_CODES = ['no_green', 'moved_by_hand', 'flaky', 'could_not_run', 'outside_code', 'several_suspects', 'not_a_task', 'culprit_found', 'reverted', 'revert_conflict', 'already_gone', 'main_rewritten', 'push_failed', 'revert_unknown', 'error'] as const satisfies readonly (keyof typeof MAIN_LINE_WORDS_1 | keyof typeof MAIN_LINE_WORDS_2 | keyof typeof MAIN_LINE_WORDS_3)[];
