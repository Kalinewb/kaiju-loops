// Wordings: why an attempt ended, the questions about it, and what the team did.
import type { MergeCause } from './runner-api.ts';
import type { Template } from './words-parts.ts';
import { text, count, plural, attempt, who, project, okTech, okPlain, keptStep, lastTry } from './words-parts.ts';

/** What stopped the tests, the install or the merge, by the cause the computer reported (MERGE_CAUSES in shared/runner-api.ts). */
const NOT_RUN: Record<MergeCause, string> = {
  memory: 'The computer stopped the tests, most likely because it ran out of memory.',
  shutdown: 'The tests were cut off, as happens when the computer shuts down.',
  too_long: 'The tests took longer than this project allows, so they were stopped. The limit is under "How it is tested" on the Loop page.',
  no_start: 'The tests could not be started on the computer.',
  no_sandbox: 'The computer cannot keep the tests inside the project folder, so they were not run. Ask whoever looks after it to set that up.',
  packages: 'The project\'s packages could not be installed. Check how they are installed, under "How it is tested" on the Loop page.',
  push_refused: 'The place where the code is kept did not accept the finished change, although nobody else had changed the main line. Its rules, or what this computer is allowed to do there, have to be changed first.',
};
/** The sentence for a cause, or nothing when there is none or it is not one of these. */
const notRun = (v: unknown): string | undefined => (typeof v === 'string' && Object.hasOwn(NOT_RUN, v) ? NOT_RUN[v as MergeCause] : undefined);

/** What a change rule (GuardRule in shared/guard.ts) found. A rule without its own entry gets the general sentence. */
const TESTS_REMOVED = 'it removed existing tests or parts of them, so it was stopped. It goes back to be redone with the tests kept.';
const LINES_REMOVED = 'it removed lines from a file that may only grow, so it was stopped. It goes back to be redone with those lines kept.';
const BROKE: Record<string, string> = {
  test_deleted: TESTS_REMOVED,
  test_lines_removed: TESTS_REMOVED,
  test_switched_off: 'it switched tests off or let only some of them run, so it was stopped. It goes back to be redone with all tests running.',
  uncommitted: 'it left part of its work unsaved, so it was stopped. It goes back to be redone with all of its work saved.',
  version_changed: 'it changed the project\'s version number, which only a release may do, so it was stopped. It goes back to be redone with the version left alone.',
  dotfile_committed: 'it added a personal settings file that does not belong in the project, so it was stopped. It goes back to be redone without that file.',
  append_only_lost: LINES_REMOVED,
  ledger_removed: LINES_REMOVED,
  append_only_exit: 'it added an early stop to a file that may only grow, so the rest of that file would no longer run. It was stopped and goes back to be redone without it.',
};

/** The technical line for an attempt that ended with a question: in the history, on the attempt and on the question's card. */
const needsTech: Template['tech'] = (p) => `${attempt(p.n)} needs the owner${p.question ? `: ${text(p.question, '')}` : ''}`;

/** What the engineer asked, as one whole line that ends like a sentence, or that it is not known. */
const itAsks = (v: unknown): string => {
  const asked = text(v, '').replace(/\s+/g, ' ');
  if (!asked) return 'What it asked was not recorded.';
  return `It asks: ${asked}${/[.!?]$/.test(asked) ? '' : '.'}`;
};

export const ATTEMPTS_WORDS = {
  // ---------- why an attempt ended without a merge: the attempt's failure (attempts.outcome) ----------
  // tech: cmd, exit, n.  plain: n.
  checks_failed: {
    tech: (p) => `${attempt(p.n)} failed: ${text(p.cmd, 'a check')}${count(p.exit) === undefined ? '' : ` (exit ${count(p.exit)})`}`,
    plain: (p) => `${attempt(p.n)} built the change, but the tests did not pass. It goes back to be fixed.`,
  },
  // tech: blocking, summary.  plain: n.
  review_blocked: {
    tech: (p) => `${attempt(p.n)} review blocked: ${text(p.blocking, 'some')} blocking finding(s)${p.summary ? `: ${text(p.summary, '')}` : ''}`,
    plain: (p) => `${attempt(p.n)} was stopped by the reviewer, who found problems that must be fixed first. It goes back with what they found.`,
  },
  // tech: rule, path.  plain: n, rule.
  guard_blocked: {
    tech: (p) => `${attempt(p.n)} refused by the change rules: ${text(p.rule, 'a rule')}${p.path ? ` (${text(p.path, '')})` : ''}`,
    plain: (p) => {
      const broke = `${attempt(p.n)} broke one of the project's rules for changes`;
      if (typeof p.rule === 'string' && Object.hasOwn(BROKE, p.rule)) return `${broke}: ${BROKE[p.rule]}`;
      return `${broke}, such as touching something it may not touch, so it was stopped. It goes back to be redone within the rules.`;
    },
  },
  // The merge sent the change back. `why` says which case it is when no files clashed: 'checks' (they failed on the combined
  // commit) or 'taken_out' (the change had been on the main line and was removed again). Without it, files clashed.
  // tech: files, base, why, detail.  plain: n, why.
  conflict: {
    tech: (p) => {
      const base = p.base ? ` against ${text(p.base, '')}` : '';
      const detail = p.detail ? `: ${text(p.detail, '')}` : '';
      if (p.why === 'checks') return `${attempt(p.n)} failed the checks once combined with newer work${base}${detail}`;
      if (p.why === 'taken_out') return `${attempt(p.n)} not added again, its change was taken back out${base}${detail}`;
      return `${attempt(p.n)} merge conflict${p.files ? ` in ${text(p.files, '')}` : ''}${base}`;
    },
    plain: (p) => {
      if (p.why === 'checks') return `${attempt(p.n)} passed its tests alone, but not together with newer work on the main line. It will be redone on top of that work, on its own.`;
      if (p.why === 'taken_out') return `${attempt(p.n)} made a change that had already been part of the project and was taken back out since, so it was not added again. It will be redone.`;
      return `${attempt(p.n)} clashed with newer work on the main line. It will be redone on top of that work, on its own.`;
    },
  },
  // tech: question.  plain: n.
  needs_you: {
    tech: needsTech,
    plain: (p) => `${attempt(p.n)} cannot go on without an answer from you. The question is waiting under "Needs you".`,
  },
  // tech: by.  plain: n.
  stopped: {
    tech: (p) => `${attempt(p.n)} stopped by ${text(p.by, 'the owner')}`,
    plain: (p) => `${attempt(p.n)} was stopped by you. It does not count against the task.`,
  },
  // The computer that built it was closing, as at every update of it. The owner did not stop anything.
  // tech: n.  plain: n.
  build_cut_off: {
    tech: (p) => `${attempt(p.n)} cut off: the runner was closing: attempt not counted`,
    plain: (p) => `${attempt(p.n)} was cut off, because the computer that worked on it was shutting down or being updated. It does not count against the task, which goes on when the computer is ready again.`,
  },
  // `restored`: a safety copy was put back and ended the job; no computer stopped answering.
  // tech: machine, lease, restored.  plain: machineName, restored.
  lost: {
    tech: (p) => {
      const lease = p.lease ? ` (${text(p.lease, '')})` : '';
      return p.restored
        ? `ended by a restore: the safety copy held an unfinished job${lease}: attempt not counted`
        : `lease expired${p.machine ? ` on ${text(p.machine, '')}` : ''}${lease}: attempt not counted`;
    },
    plain: (p) => p.restored
      ? 'A safety copy was put back while this was unfinished, so this try ended. It does not count against the task, which starts again when its loop runs.'
      : `${text(p.machineName, 'The computer')} stopped answering while this was being built, so the work was lost. It does not count against the task, and it starts again.`,
  },
  // tech: window, until, provider.  plain: until.
  limit: {
    tech: (p) => `provider limit${p.window ? ` (${text(p.window, '')})` : ''}${p.until ? ` until ${text(p.until, '')}` : ''}: attempt not counted`,
    plain: (p) => `The AI plan's usage limit was reached, so the work paused${p.until ? ` until ${text(p.until, '')}` : ' until it resets'}. It does not count against the task.`,
  },
  // tech: detail.  plain: cause.
  env_failed: {
    tech: (p) => `environment failure${p.detail ? `: ${text(p.detail, '')}` : ''}: attempt not counted`,
    plain: (p) => {
      const why = notRun(p.cause);
      return why ? `${why} This try does not count against the task. It starts again.`
        : 'Something on the computer went wrong, not the change itself, so this try does not count against the task. It starts again.';
    },
  },
  // A review that hit a usage limit: the change is kept and reviewed later. tech: n, window, until.  plain: until.
  review_limit: {
    tech: (p) => `${attempt(p.n)} review hit the provider limit${p.window ? ` (${text(p.window, '')})` : ''}${p.until ? ` until ${text(p.until, '')}` : ''}: change kept, review queued again, not counted`,
    plain: (p) => `The AI plan's usage limit was reached during the review. The finished change is kept and will be reviewed ${p.until ? `after ${text(p.until, '')}` : 'when the limit resets'}. It does not count against the task.`,
  },
  // A review run that did not finish: the change is kept and reviewed again. tech: n, detail.  plain: none.
  // Tests or a merge that did not finish: the change is kept and only that step runs again. tech: n, step, detail.  plain: step.
  step_retry: {
    tech: (p) => `${attempt(p.n)} ${keptStep(p.step).tech} did not finish${p.detail ? `: ${text(p.detail, '')}` : ''}: change kept, ${keptStep(p.step).tech} queued again, not counted`,
    plain: (p) => `Something went wrong during ${keptStep(p.step).during}. The finished change is kept and only ${keptStep(p.step).runs} again. It does not count against the task.`,
  },
  // VibMngr on the computer was closed during a step. tech: n, step.  plain: step.
  step_stopped: {
    tech: (p) => `${attempt(p.n)} ${keptStep(p.step).tech} cut off because VibMngr on the computer was closing: change kept, ${keptStep(p.step).tech} queued again, not counted`,
    plain: (p) => `VibMngr on the computer was closed during ${keptStep(p.step).during}. The finished change is kept and only ${keptStep(p.step).runs} again. It does not count against the task.`,
  },
  // A review run that did not finish: the change is kept and reviewed again. tech: n, detail.  plain: none.
  review_retry: {
    tech: (p) => `${attempt(p.n)} review did not finish${p.detail ? `: ${text(p.detail, '')}` : ''}: change kept, review queued again, not counted`,
    plain: () => 'The review could not be finished. The finished change is kept and will be reviewed again. It does not count against the task.',
  },
  // tech: cmd.  plain: none.
  requeued_red: {
    tech: (p) => `requeued: the main line was red${p.cmd ? ` and fails the same command: ${text(p.cmd, '')}` : ''}: attempt not counted`,
    plain: () => 'The main line was failing its tests, so this task was put back in the queue until that is fixed. It does not count against the task.',
  },

  // The build ended without a usable change (no commit, or the engineer's run failed). Counted, like a failed check.
  // tech: why.  plain: n.
  build_failed: {
    tech: (p) => `${attempt(p.n)} build failed: ${text(p.why, 'no result')}`,
    plain: (p) => `${attempt(p.n)} did not produce a usable change, so it counts as a failed try. It goes back to be done again.`,
  },

  // ---------- what the team did (events.text) ----------
  // tech: sha, n.  plain: n, reviewed.
  merged: {
    tech: (p) => `merged${p.sha ? ` ${text(p.sha, '').slice(0, 12)}` : ''} on attempt ${count(p.n) ?? '?'}`,
    plain: (p) => `${attempt(p.n)} passed its tests${p.reviewed === false ? '' : ' and the review'}, and the change is now part of the project.`,
  },
  // The question an engineer asks, as its card under "Needs you" says it. tech: n, question.  plain: n, asked.
  question_engineer_asks: {
    tech: needsTech,
    plain: (p) => `${attempt(p.n)} cannot go on without an answer from you. ${itAsks(p.asked)}`,
  },
  // The question asked when a task used up its tries. tech: n, last.  plain: n, last_code (the code the last counted try ended with).
  question_attempts_cap: {
    tech: (p) => `attempt cap reached after ${count(p.n) ?? '?'} counted attempts${p.last ? `; last: ${text(p.last, '')}` : ''}`,
    plain: (p) => `The engineers tried ${count(p.n) === undefined ? 'several times' : plural(count(p.n)!, 'time', 'times')} and did not get it working.${lastTry(p.last_code)} Tell them what to try next, or drop the task.`,
  },

  // The question asked when the machine failed several times in a row. tech: n, last.  plain: cause.
  question_env_cap: {
    tech: (p) => `environment failed ${count(p.n) ?? '?'} attempts in a row; stopped${p.last ? `; last: ${text(p.last, '')}` : ''}`,
    plain: (p) => {
      const why = notRun(p.cause);
      return `${why ? `${why} This happened` : 'Something on the computer went wrong'} several times in a row, so the work has stopped and is not costing any more money. Fix the cause and try again, or drop the task.`;
    },
  },

  // The question asked when a finished change needs the owner's OK before it merges. tech: kind.  plain: kind (every_change, high_risk or sensitive_area).
  question_needs_ok: {
    tech: (p) => `waiting for the owner's OK before the merge: ${okTech(p.kind)} (${text(p.kind, 'unknown')})`,
    plain: (p) => `${okPlain(p.kind)} Merge it, send it back to be done again, or drop it.`,
  },
} satisfies Record<string, Template>;

/** The codes that explain why an attempt did not merge: the same names as `attempts.outcome`, without `merged`. */
export const ATTEMPT_FAILURE_CODES = ['checks_failed', 'review_blocked', 'guard_blocked', 'conflict', 'needs_you', 'stopped', 'lost', 'limit', 'env_failed', 'requeued_red'] as const satisfies readonly (keyof typeof ATTEMPTS_WORDS)[];
