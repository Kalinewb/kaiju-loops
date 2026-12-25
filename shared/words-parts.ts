// What the area files of the wording table (shared/words-*.ts) share: the shape of an entry and the small helpers.
// Pure: no I/O.
import { boardColumnName } from './board.ts';
import type { MergeCause } from './runner-api.ts';

/** What a template may read. Plain texts use only the names and figures marked (plain) in each code's comment. */
export type WordParams = Record<string, string | number | boolean | undefined>;

export interface Template { tech(p: WordParams): string; plain(p: WordParams): string }

export const text = (v: unknown, fallback: string): string => {
  const s = v === undefined || v === null ? '' : String(v).trim();
  return s === '' ? fallback : s;
};
export const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
export const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
/** How long something has lasted: "2 h 5 min" (tech) or "2 hours" (plain), or nothing when it is not known. */
export const lastedTech = (v: unknown): string => {
  const n = count(v); if (n === undefined) return '';
  const m = Math.max(0, Math.floor(n)), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return m < 60 ? `${m} min` : h < 24 ? `${h} h ${m % 60} min` : `${d} d ${h % 24} h`;
};
export const lastedPlain = (v: unknown): string => {
  const n = count(v); if (n === undefined) return '';
  const m = Math.floor(n), h = Math.floor(m / 60);
  return m < 1 ? 'less than a minute' : m < 60 ? plural(m, 'minute', 'minutes') : h < 24 ? plural(h, 'hour', 'hours') : plural(Math.floor(h / 24), 'day', 'days');
};
export const forPlain = (p: WordParams) => (lastedPlain(p.minutes) ? ` for ${lastedPlain(p.minutes)}` : '');
/** "Attempt 2", or "This attempt". */
export const attempt = (v: unknown): string => { const n = count(v); return n === undefined ? 'This attempt' : `Attempt ${n}`; };
/** The step of a built change that is run again: its short name, "during ..." and "only ... again". An unknown one still reads well. */
export const keptStep = (v: unknown): { tech: string; during: string; runs: string } => ({
  tests: { tech: 'tests', during: 'the tests', runs: 'the tests run' },
  review: { tech: 'review', during: 'the review', runs: 'the review runs' },
  merge: { tech: 'merge', during: 'the merge', runs: 'the merge runs' },
})[text(v, '') as 'tests'] ?? { tech: 'last step', during: 'the last step', runs: 'that step runs' };

/** What stopped a step of the work, by the cause the computer reported (MERGE_CAUSES in shared/runner-api.ts). */
const NOT_RUN: Record<MergeCause, string> = {
  memory: 'The computer stopped the tests, most likely because it ran out of memory.',
  shutdown: 'The tests were cut off, as happens when the computer shuts down.',
  too_long: 'The tests took longer than this project allows, so they were stopped. The limit is under "How it is tested" on the Checks and approvals page.',
  no_start: 'The tests could not be started on the computer.',
  no_sandbox: 'The computer cannot keep the tests inside the project folder, so they were not run. Ask whoever looks after it to set that up.',
  packages: 'The project\'s packages could not be installed. Check how they are installed, under "How it is tested" on the Checks and approvals page.',
  code_not_fetched: 'The place where the code is kept did not answer, or did not let this computer in, so this computer could not get the code.',
  push_refused: 'The place where the code is kept did not accept the finished change, although nobody else had changed the main line. Its rules, or what this computer is allowed to do there, have to be changed first.',
  main_moving: 'Other changes kept reaching the main line while this finished change was being added, so it did not get in.',
  code_unreachable: 'The place where the code is kept did not answer, or did not let this computer in, so the finished change could not be added.',
};
/** The sentence for a cause, or nothing when there is none or it is not one of these. */
export const notRun = (v: unknown): string | undefined => (typeof v === 'string' && Object.hasOwn(NOT_RUN, v) ? NOT_RUN[v as MergeCause] : undefined);

export const who = (v: unknown, fallback = 'The engineer') => text(v, fallback);
export const project = (v: unknown) => text(v, 'The project');
export const since = (v: unknown) => { const s = text(v, ''); return s ? ` since ${s}` : ''; };
/** Where a task is, said by the Now board's own column names ("in Merged today"); the stages the board does not show get plain names. */
export const OFF_BOARD_PLACE: Record<string, string> = { triage: 'an idea being shaped', held: 'on hold', dropped: 'dropped' };
export const taskPlace = (stage: string): string | undefined => {
  const column = boardColumnName(stage);
  return column === null ? OFF_BOARD_PLACE[stage] : `in ${column}`;
};
/** Why a finished change waits for the owner's OK, by the kind of approval the project asked for: [technical, plain, after "because"]. */
export const OK_REASON: Record<string, [string, string]> = {
  every_change: ['the project asks for an OK on every change', 'you asked to approve every change'],
  high_risk: ['the change is high risk', 'it is a high-risk change'],
  sensitive_area: ['the change touches a sensitive area', 'it touches a sensitive area'],
};
export const okTech = (v: unknown) => OK_REASON[text(v, '')]?.[0] ?? 'the project asks for an OK';
/** "This change is ready. It waits for your OK before it joins the main line, because it is a high-risk change." */
export const okPlain = (v: unknown) => `This change is ready. It waits for your OK before it joins the main line${OK_REASON[text(v, '')] ? `, because ${OK_REASON[text(v, '')]![1]}` : ''}.`;
/** "a sensitive area: login and tokens". `areas` is the names already listed, `count` how many there are. */
export const sensitive = (p: WordParams) => `${(count(p.count) ?? 1) === 1 ? 'a sensitive area' : 'sensitive areas'}${text(p.areas, '') ? `: ${text(p.areas, '')}` : ''}`;

/** What a change rule (GuardRule in shared/guard.ts) found, for the task's history and the questions about the last try. */
const TESTS_REMOVED = 'it removed existing tests or parts of them';
const LINES_REMOVED = 'it removed lines from a file that may only grow';
export const RULE_FOUND: Record<string, string> = {
  owner_only_path: 'it changed a file that only you may change',
  protected_path: 'it changed a protected file',
  test_deleted: TESTS_REMOVED,
  test_lines_removed: TESTS_REMOVED,
  test_switched_off: 'it switched tests off or let only some of them run',
  uncommitted: 'it left part of its work unsaved',
  version_changed: 'it changed the project\'s version number, which only a release may do',
  dotfile_committed: 'it added a personal settings file that does not belong in the project',
  append_only_lost: LINES_REMOVED,
  ledger_removed: LINES_REMOVED,
  append_only_exit: 'it added an early stop to a file that may only grow, so the rest of that file would no longer run',
};

/** How the last counted try ended, by its code: one plain sentence for the questions to the owner. Any other code has none. */
const LAST_TRY: Record<string, string> = {
  checks_failed: 'In the last try the change was built, but the tests did not pass.',
  build_failed: 'The last try produced no usable change.',
  review_blocked: 'In the last try the reviewer found problems that had to be fixed first.',
  guard_blocked: 'The last try broke one of the project\'s rules for changes.',
  // True for a clash, for tests that failed together with newer work, and for a change that was taken back out.
  conflict: 'The change from the last try could not be added to the main line.',
};
/** `rule` is the change rule the try broke; it is said only after `guard_blocked`, and only when it is a known one. */
export const lastTry = (v: unknown, rule?: unknown) => {
  const code = text(v, '');
  if (!Object.hasOwn(LAST_TRY, code)) return '';
  const found = code === 'guard_blocked' && typeof rule === 'string' && Object.hasOwn(RULE_FOUND, rule) ? RULE_FOUND[rule] : undefined;
  return ` ${found ? `${LAST_TRY[code]!.slice(0, -1)}: ${found}.` : LAST_TRY[code]}`;
};

// ---------- a job that waits or did not come (looks, mock, promises, reading the project, start talk) ----------
// `job` is how the technical text names it. The other arguments are the plain text's own words.

/** The four ways a job gives nothing. `closing` is what that left undone; `own` replaces a plain text that says it otherwise.
 *  tech: detail, window.  plain: until (the time of day the limit lifts). No error text is ever plain. */
export const jobGone = (job: string, closing: string, own: { failed?: string; machine?: string; lost?: string } = {}) => ({
  failed: { tech: (p: WordParams) => `${job} failed: ${text(p.detail, 'no detail given')}`, plain: () => own.failed ?? `Something went wrong, so ${closing}. Try again.` },
  machine: { tech: (p: WordParams) => `${job} could not run on the machine: ${text(p.detail, 'no detail given')}`, plain: () => own.machine ?? `The computer could not run the AI provider, so ${closing}. Try again.` },
  lost: { tech: () => `${job} lost: the lease ran out before the machine answered`, plain: () => own.lost ?? `The computer stopped answering, so ${closing}. Try again.` },
  limit: {
    tech: (p: WordParams) => `${job} failed: the provider hit its ${text(p.window, 'usage')} limit`,
    plain: (p: WordParams) => `The AI provider reached its usage limit, so ${closing}. Try again after ${text(p.until, 'it lifts')}.`,
  },
});

/** Why a queued job has not been picked up. `back` and `free` are the sentences that end the two plain texts.
 *  tech: machineName, since.  plain: machineName, since (the time of day the machine was last heard from). */
export const jobQueued = (job: string, back: string, free: string) => ({
  machine: {
    tech: (p: WordParams) => `${job} queued: no heartbeat from ${text(p.machineName, 'the machine')}${since(p.since)}`,
    plain: (p: WordParams) => {
      const name = text(p.machineName, '');
      return `The computer${name ? ` "${name}"` : ''} has not answered${since(p.since)}. ${back}`;
    },
  },
  slots: {
    tech: (p: WordParams) => `${job} queued: every engineer slot of ${text(p.machineName, 'the machine')} holds a job`,
    plain: (p: WordParams) => {
      const name = text(p.machineName, '');
      return `All places for work on ${name ? `"${name}"` : 'the computer'} are taken. ${free}`;
    },
  },
  pickup: { tech: () => `${job} queued: the machine has not claimed the job yet`, plain: () => 'The computer picks this up within a few seconds.' },
});
