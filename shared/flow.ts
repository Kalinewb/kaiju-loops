// The task state machine: a pure function, `next(task, attempt, event, policy)`, that says what happens when
// something happens to a task (docs/ARCHITECTURE.md section 5). It touches no database and reads no clock.
// server/engine/apply.ts writes what it returns, in one transaction.
//
// Covered: ready -> building -> tests -> review -> merging -> merged, every way back to ready (failed checks, broken
// change rules, blocked review, conflict, lost lease, limit, environment failure), building -> held on a question, and
// the step after `maxAttempts` counted failures: held with the product manager's split under way when the policy allows
// one (`canSplit`, see server/engine/split.ts), else held with a question. Prototype projects skip the review, unless a rule
// names a second person to check the change (`secondReview`).
//
// A step of a built change that did not finish throws nothing away: after tests that could not run, a failed review run or
// merge, the runner's own failure or a lost lease the task stays in its stage, its attempt stays open and the same step is
// queued again for the same commit. A usage limit does the same for a review. Only a decision ends the attempt (a failed test,
// a broken change rule, a refusal, a conflict), or more than `ENV_FAILED_CAP` runs that did not finish, the three steps
// counted together. A run cut off because the runner was closing is queued again and not counted, and neither is a limit.
//
// Failed checks are not counted (`requeued_red`) when the command that failed is one the main line itself fails (`redMain`).
//
// A change that needs the owner's OK (docs/PRODUCT.md, decisions of 2026-12-22) stops where the merge would start: the task
// is held with the cause `held_for_ok`, its attempt stays open, and one question asks the owner. `owner_approve` then moves
// it to merging with the merge job.
//
// Two moves are made outside next(), by their own code: held -> ready when the owner picks a 'retry' answer (the questions
// route, server/routes/questions.ts), and merged -> ready on a revert after a red batch (the bisect's finish,
// server/engine/bisect-finish.ts). The owner's Stop is done here (`owner_stop`: ready, building, tests, review or merging ->
// held, no question), and so is the owner's Start (`owner_start`: held -> ready); their Undo is the tasks table's whole-row
// Undo (server/engine/task-undo.ts).
import type { ApprovalKind } from './approvals.ts';
import { shownPath } from './shown-path.ts';
import { timeOfDay } from './time-of-day.ts';
import type { WordParams } from './words.ts';
import type { BuildResult, ChecksResult, JobKind, MergeResult, ProjectStage, ReviewResult, ReviewVerdict, Tier } from './runner-api.ts';
import { byImportance } from './guard.ts';

export type Stage = 'triage' | 'ready' | 'building' | 'tests' | 'review' | 'merging' | 'merged' | 'held' | 'dropped';
export type PhaseName = 'waiting_start' | 'building' | 'waiting_tests' | 'tests' | 'waiting_review' | 'review' | 'merging' | 'waiting_red' | 'waiting_slot' | 'waiting_overlap' | 'waiting_limit' | 'waiting_deps' | 'asleep' | 'held';
export type Outcome = 'merged' | 'checks_failed' | 'review_blocked' | 'guard_blocked' | 'conflict' | 'needs_you' | 'stopped' | 'lost' | 'limit' | 'env_failed' | 'requeued_red';

export interface FlowTask {
  id: string; stage: Stage; attemptsCount: number; solo: boolean;
  /** The task is held for the owner's OK (its open wait has the cause `held_for_ok`). Absent means no. */
  heldForOk?: boolean;
  /** How many attempts in a row ended env_failed before the one now ending (the engine reads it; see `ENV_FAILED_CAP`). */
  envFailedInRow?: number;
  /**
   * How many runs of the open attempt's tests, review and merge did not finish (failed, or lost with its lease), the one now
   * ending included. Limits and runs cut off by a closing runner are not counted. The engine reads it; absent means none (see
   * `ENV_FAILED_CAP`).
   */
  stepFailedRuns?: number;
  /** Critical tasks and repairs are not held for a red main line, so their failures always count (see `redMain`). */
  priority?: string; kind?: string;
}
export interface FlowAttempt { id: string; n: number }
/** The rules of the project the task belongs to. */
export interface FlowPolicy {
  projectStage: ProjectStage; maxAttempts: number;
  /**
   * May the product manager split the task when its tries are used up? Absent means no. The engine sets it for a task with no
   * parent that was never split, in a project with a working product manager; every other task asks the owner at once.
   */
  canSplit?: boolean;
  /**
   * A rule under "Who gets what" names a second person who checks this change (server/engine/assign.ts `secondPerson`), so it is
   * reviewed in every stage, Prototype too. Absent means no.
   */
  secondReview?: boolean;
  /**
   * The kind of approval this change needs before it merges (shared/approvals.ts `needsApproval`). Absent means it needs none,
   * so a caller that knows nothing about approvals merges as before.
   */
  needsOk?: ApprovalKind;
  /** The main line is red now. Absent means it is green. */
  redMain?: RedMain;
  /** The wait before a step that did not finish runs again, from now (the engine reads the clock). Absent means it waits for its turn. */
  retryWait?: PhaseSpec;
}
export interface RedMain {
  /**
   * The project's own stage. `projectStage` can be stricter (a sensitive area), but new work is held by the project's own
   * (server/engine/claim.ts), so this is what says whether a task put back would wait.
   */
  stage: ProjectStage;
  /** The commands that failed in the latest red run of the whole test suite. */
  failing: readonly string[];
}

/** A recorded text before it is written: the code and what its two wordings read (shared/words.ts). */
export interface Cause { code: string; params: WordParams }

export type FlowEvent =
  /** A runner took the task: a free slot, no overlap. `attemptId` and `n` are made by the caller (n counts every attempt, counted or not). */
  | { type: 'claim'; attemptId: string; n: number; machineId: string; personId: string | null; personName?: string; tier: Tier;
      /** Why this person: the engine's own reason (a rule or the owner's choice). Without one, a free slot. A raised tier replaces it. */
      reason?: Cause }
  /** The checks job was leased: the test run starts. */
  | { type: 'checks_started' }
  | { type: 'build_done'; result: BuildResult }
  | { type: 'checks_done'; result: ChecksResult }
  | { type: 'review_done'; result: ReviewResult }
  | { type: 'merge_done'; result: MergeResult }
  /** The runner said it could not do the job at all (its own failure, not the change's). */
  | { type: 'job_failed'; error: string }
  /** The owner pressed Stop (POST /api/tasks/:id/stop): the task is held with no question, and nothing starts it until the owner says so. */
  | { type: 'owner_stop' }
  /** The owner pressed Start on a stopped task (POST /api/tasks/:id/start): a held task goes back to ready, waiting for its turn. */
  | { type: 'owner_start' }
  /** The owner chose "Merge it" on the question of a task held for an OK: the merge starts. Fits no other task. */
  | { type: 'owner_approve' }
  /**
   * The lease ran out: the machine stopped answering. `since` and `machineName` are for the words. `restored`: no computer
   * stopped answering, a safety copy was put back and ended the job.
   */
  | { type: 'lease_lost'; machine?: string; machineName?: string; since?: string; lease?: string; restored?: boolean };

export interface PhaseSpec { phase: PhaseName; cause?: Cause }
export interface EventSpec { kind: 'assigned' | 'moved' | 'merged' | 'escalated' | 'question'; text: Cause; data: Record<string, unknown> }
export interface QuestionSpec {
  kind: 'question' | 'out_of_reach' | 'limit' | 'decision';
  blocksText: string;
  body: Cause;
  choices: { label: string; action: string; primary?: boolean }[];
}

export interface Transition {
  stage: Stage;
  /** Jobs to queue. The caller fills in each one's payload from the rows. */
  jobs: { kind: 'build' | 'checks' | 'review' | 'merge' }[];
  /** The phase that starts now; the one that was open ends now. null when the task is done. */
  phase: PhaseSpec | null;
  events: EventSpec[];
  attemptCreate?: { id: string; n: number; machineId: string; personId: string | null; tier: Tier; branch: string };
  attemptSet?: { headSha?: string; baseSha?: string; filesChanged?: string[]; reviewVerdict?: ReviewVerdict };
  /** The attempt ends: why, whether it counts against the task, and its failure text. */
  attemptEnd?: { outcome: Outcome; counted: boolean; fail?: Cause };
  task: { attemptsCount?: number; solo?: boolean; mergedSha?: string; assignReason?: Cause; assigneePersonId?: string };
  question?: QuestionSpec;
}

/** The question to the owner when a task cannot go on by itself: try again, or drop it. The same one for the cap and for a failed split. */
export function attemptsQuestion(body: Cause): QuestionSpec {
  return {
    kind: 'question', blocksText: 'This task waits for your answer. Nothing else on it runs until then.', body,
    choices: [{ label: 'Try again', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }],
  };
}

/** The question to the owner when a finished change waits for their OK: merge it, send it back, or drop it. */
export function approvalQuestion(body: Cause): QuestionSpec {
  return {
    kind: 'decision', blocksText: 'This change waits for your OK. Nothing else on it runs until then.', body,
    choices: [{ label: 'Merge it', action: 'approve', primary: true }, { label: 'Send it back', action: 'retry' }, { label: 'Drop it', action: 'drop' }],
  };
}

const TIERS: Tier[] = ['small', 'standard', 'strong'];
/** After two counted failures, the next attempt uses the next tier up (the lead's escalation). */
export const ESCALATE_AFTER = 2;
export function escalate(tier: Tier, failures: number): Tier {
  if (failures < ESCALATE_AFTER) return tier;
  return TIERS[Math.min(TIERS.indexOf(tier) + 1, TIERS.length - 1)];
}

/**
 * After this many environment failures in a row, this one included, the task stops and asks the owner. It is also how many
 * times the tests, review and merge of one attempt may fail to finish and be run again; the next such failure ends it.
 */
export const ENV_FAILED_CAP = 3;

export const branchName = (taskId: string, n: number) => `loop/${taskId}-a${n}`;

const waitingStart: PhaseSpec = { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } };
const RUNNING: readonly Stage[] = ['building', 'tests', 'review', 'merging'];
/** Where the owner's Stop applies: waiting for its turn, or started and not yet ended. */
export const STOPPABLE: readonly Stage[] = ['ready', ...RUNNING];

interface Ended {
  outcome: Outcome; code: string; params: WordParams;
  counted: boolean; solo?: boolean;
  /** The wait after it, when it goes back to ready. Defaults to waiting for its turn. */
  phase?: PhaseSpec;
}

/** The attempt is over without a merge: back to ready, or held with a question when the tries are used up. */
function ended(task: FlowTask, a: FlowAttempt, policy: FlowPolicy, o: Ended): Transition {
  const attemptsCount = task.attemptsCount + (o.counted ? 1 : 0);
  const words: Cause = { code: o.code, params: { n: a.n, ...o.params } };
  const t: Transition = {
    stage: 'ready', jobs: [], phase: o.phase ?? waitingStart,
    events: [{ kind: 'moved', text: words, data: { attempt: a.n, outcome: o.outcome, counted: o.counted } }],
    attemptEnd: { outcome: o.outcome, counted: o.counted, fail: words },
    task: { attemptsCount, ...(o.solo ? { solo: true } : {}) },
  };
  const ask = (body: Cause, why: string, data: Record<string, unknown>) => {
    t.stage = 'held';
    t.phase = { phase: 'held', cause: { code: 'held', params: { why } } };
    t.question = attemptsQuestion(body);
    t.events.push({ kind: 'question', text: body, data });
  };
  if (o.counted && attemptsCount >= policy.maxAttempts) {
    if (policy.canSplit) {
      // The product manager is asked to cut the task up (server/engine/split.ts). No question: the owner hears only if it cannot be split.
      t.stage = 'held';
      t.phase = { phase: 'held', cause: { code: 'split_waiting', params: { n: attemptsCount } } };
    } else {
      // A conflict's `why` is a fixed word that picks its wording (shared/words-attempts.ts), not a reason to quote.
      const last = typeof o.params.cmd === 'string' ? o.params.cmd : o.code !== 'conflict' && typeof o.params.why === 'string' ? o.params.why : undefined;
      const lastRule = o.code === 'guard_blocked' && typeof o.params.rule === 'string' ? { last_rule: o.params.rule } : {};
      ask({ code: 'question_attempts_cap', params: { n: attemptsCount, last, last_code: o.code, ...lastRule } }, 'attempts used up', { attempts: attemptsCount });
    }
  } else if (o.outcome === 'env_failed') {
    // Not counted, so the attempt cap never sees it: a broken setting or machine would start a paid build for good.
    const inRow = (task.envFailedInRow ?? 0) + 1;
    if (inRow >= ENV_FAILED_CAP) {
      const detail = typeof o.params.detail === 'string' ? o.params.detail : undefined;
      const cause = typeof o.params.cause === 'string' ? o.params.cause : undefined;
      ask({ code: 'question_env_cap', params: { n: inRow, last: detail, cause } }, 'the machine failed repeatedly', { env_failures: inRow });
    }
  }
  return t;
}

/**
 * Is this failed check the main line's own failure, not the change's? Only for a task that is then held until the main line
 * works again (the same test as `redHeld` in server/engine/claim.ts): any other would start again at once, for nothing, forever.
 */
function failsOnMainLine(task: FlowTask, red: RedMain | undefined, cmd: string | undefined): boolean {
  if (!red || red.stage === 'prototype' || task.priority === 'critical' || task.kind === 'repair') return false;
  return cmd !== undefined && red.failing.includes(cmd);
}

/**
 * The change passed what it had to pass: it goes to the merge, or waits for the owner's OK first (the policy says which).
 * A change that waits keeps its attempt open: the merge uses it, and so does "Send it back".
 */
function toMerge(attempt: FlowAttempt, policy: FlowPolicy): Transition {
  const kind = policy.needsOk;
  if (!kind) return { stage: 'merging', jobs: [{ kind: 'merge' }], phase: { phase: 'merging' }, events: [], task: {} };
  const body: Cause = { code: 'question_needs_ok', params: { kind } };
  return {
    stage: 'held', jobs: [], phase: { phase: 'held', cause: { code: 'held_for_ok', params: { kind } } },
    events: [{ kind: 'question', text: body, data: { attempt: attempt.n, approval: kind } }], task: {}, question: approvalQuestion(body),
  };
}

type Limit = { window: string; resets_at?: number; tech: string } | undefined;
const limitParams = (limit: Limit) => ({ window: limit?.window, until: limit?.resets_at === undefined ? undefined : timeOfDay(limit.resets_at) });

/** A limit pauses the work: the attempt is not counted, and the task waits for the limit to lift. */
function limited(task: FlowTask, a: FlowAttempt, policy: FlowPolicy, limit: Limit): Transition {
  const params = limitParams(limit);
  return ended(task, a, policy, { outcome: 'limit', code: 'limit', params, counted: false, phase: { phase: 'waiting_limit', cause: { code: 'waiting_limit', params } } });
}

/** The stages of a built change: each has one step that is run again when it does not finish. */
export type KeptStage = 'tests' | 'review' | 'merging';
export type KeptStep = 'tests' | 'review' | 'merge';
export const KEPT_STEPS: Record<KeptStage, { step: KeptStep; job: 'checks' | 'review' | 'merge' }> = {
  tests: { step: 'tests', job: 'checks' }, review: { step: 'review', job: 'review' }, merging: { step: 'merge', job: 'merge' },
};
export const isKeptStage = (stage: Stage): stage is KeptStage => Object.hasOwn(KEPT_STEPS, stage);

/** The phase of a step that is queued and waits for nothing but its turn. */
export function queuedPhase(stage: KeptStage): PhaseSpec {
  if (stage === 'merging') return { phase: 'merging' };
  const phase = stage === 'tests' ? 'waiting_tests' : 'waiting_review';
  return { phase, cause: { code: phase, params: {} } };
}

/** The built change waits for another run of its step: the attempt stays open, nothing is counted, and the same commit is queued again. */
function stepAgain(stage: KeptStage, a: FlowAttempt, phase: PhaseSpec, text: Cause, outcome: Outcome): Transition {
  return { stage, jobs: [{ kind: KEPT_STEPS[stage].job }], phase, events: [{ kind: 'moved', text, data: { attempt: a.n, outcome, counted: false } }], task: {} };
}

/**
 * A run of a step that did not finish: it is run again, up to `ENV_FAILED_CAP` times for one attempt, and the next one ends the
 * attempt as an environment failure. `lost` is the wait of a lost lease, which says the computer stopped answering.
 */
function stepFailed(stage: KeptStage, task: FlowTask, a: FlowAttempt, policy: FlowPolicy, detail: string, lost?: PhaseSpec, cause?: string): Transition {
  if ((task.stepFailedRuns ?? 0) > ENV_FAILED_CAP) return ended(task, a, policy, { outcome: 'env_failed', code: 'env_failed', params: { detail, cause }, counted: false, ...(lost ? { phase: lost } : {}) });
  const named = cause ? { cause } : {};
  const text: Cause = stage === 'review'
    ? { code: 'review_retry', params: { n: a.n, detail, ...named } }
    : { code: 'step_retry', params: { n: a.n, step: KEPT_STEPS[stage].step, detail, ...named } };
  return stepAgain(stage, a, lost ?? naming(policy.retryWait ?? queuedPhase(stage), cause), text, lost ? 'lost' : 'env_failed');
}

/** The rest before a kept step runs again, naming what stopped the run that just ended: the caller's wait may not say it. */
function naming(wait: PhaseSpec, cause?: string): PhaseSpec {
  if (!cause || wait.cause?.code !== 'waiting_retry_kept') return wait;
  return { ...wait, cause: { ...wait.cause, params: { ...wait.cause.params, cause } } };
}

/** A step the runner cut off because it was closing: queued again, and not one of the runs that count. */
function stepStopped(stage: KeptStage, a: FlowAttempt): Transition {
  return stepAgain(stage, a, queuedPhase(stage), { code: 'step_stopped', params: { n: a.n, step: KEPT_STEPS[stage].step } }, 'stopped');
}

/** What a failed build or run means, by the state the provider ended in. */
function buildFailure(task: FlowTask, a: FlowAttempt, policy: FlowPolicy, r: BuildResult): Transition {
  switch (r.outcome) {
    case 'limit': return limited(task, a, policy, r.limit);
    case 'env_failed': return ended(task, a, policy, { outcome: 'env_failed', code: 'env_failed', params: { detail: r.detail, cause: r.cause }, counted: false });
    // Only a closing runner gets here: the owner's Stop ends the attempt itself (`owner_stop`), and the late result of its job is ignored.
    case 'aborted': return ended(task, a, policy, { outcome: 'stopped', code: 'build_cut_off', params: {}, counted: false });
    case 'no_change': return ended(task, a, policy, { outcome: 'checks_failed', code: 'build_failed', params: { why: 'no new commits' }, counted: true });
    default: return ended(task, a, policy, { outcome: 'checks_failed', code: 'build_failed', params: { why: `${r.outcome}${r.detail ? `: ${r.detail}` : ''}` }, counted: true });
  }
}

export function next(task: FlowTask, attempt: FlowAttempt | null, event: FlowEvent, policy: FlowPolicy): Transition | null {
  if (event.type === 'claim') {
    if (task.stage !== 'ready') return null;
    const tier = escalate(event.tier, task.attemptsCount);
    const escalated = tier !== event.tier;
    const person = event.personName;
    const reason: Cause = escalated
      ? { code: 'assign_escalated', params: { person, from: event.tier, to: tier, after: task.attemptsCount } }
      : event.reason ?? { code: 'assign_free', params: { person } };
    const events: EventSpec[] = [{ kind: 'assigned', text: reason, data: { attempt: event.n, machine: event.machineId, tier } }];
    if (escalated) events.push({ kind: 'escalated', text: reason, data: { attempt: event.n, from: event.tier, to: tier } });
    return {
      stage: 'building', jobs: [{ kind: 'build' }], phase: { phase: 'building' }, events,
      attemptCreate: { id: event.attemptId, n: event.n, machineId: event.machineId, personId: event.personId, tier, branch: branchName(task.id, event.n) },
      task: { assignReason: reason, ...(event.personId ? { assigneePersonId: event.personId } : {}) },
    };
  }
  if (event.type === 'owner_stop') {
    if (!STOPPABLE.includes(task.stage)) return null;
    // The owner decided, so nobody is asked: no question, a held phase whose cause says who stopped it. The open attempt, if
    // any, ends as stopped and is not counted.
    const t: Transition = {
      stage: 'held', jobs: [], phase: { phase: 'held', cause: { code: 'held_stopped', params: {} } },
      events: [{ kind: 'moved', text: { code: 'task_stopped', params: { from: task.stage, ...(attempt ? { n: attempt.n } : {}) } }, data: { from: task.stage, to: 'held', by: 'owner', ...(attempt ? { attempt: attempt.n } : {}) } }],
      task: {},
    };
    if (attempt) t.attemptEnd = { outcome: 'stopped', counted: false, fail: { code: 'stopped', params: { n: attempt.n, by: 'the owner' } } };
    return t;
  }
  if (event.type === 'owner_start') {
    // Only a held task: the route checks that it was the owner's stop that holds it. No jobs, no attempt, no count changes.
    if (task.stage !== 'held') return null;
    return {
      stage: 'ready', jobs: [], phase: { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } },
      events: [{ kind: 'moved', text: { code: 'task_started', params: {} }, data: { from: 'held', to: 'ready', by: 'owner' } }],
      task: {},
    };
  }
  if (!attempt) return null;

  switch (event.type) {
    case 'checks_started':
      if (task.stage !== 'tests') return null;
      return { stage: 'tests', jobs: [], phase: { phase: 'tests' }, events: [], task: {} };

    case 'build_done': {
      if (task.stage !== 'building') return null;
      const r = event.result;
      if (r.outcome === 'ok') {
        return {
          stage: 'tests', jobs: [{ kind: 'checks' }], phase: { phase: 'waiting_tests', cause: { code: 'waiting_tests', params: {} } }, events: [],
          attemptSet: { headSha: r.head_sha, baseSha: r.base_sha, filesChanged: r.files_changed }, task: {},
        };
      }
      if (r.outcome === 'needs_you') {
        const body: Cause = { code: 'needs_you', params: { n: attempt.n, question: r.question } };
        return {
          stage: 'held', jobs: [], phase: { phase: 'held', cause: { code: 'held', params: { why: r.question } } },
          events: [{ kind: 'question', text: body, data: { attempt: attempt.n } }],
          attemptEnd: { outcome: 'needs_you', counted: false, fail: body }, task: {},
          question: { kind: 'question', blocksText: 'This task waits for your answer. Nothing else on it runs until then.', body: { code: 'question_engineer_asks', params: { n: attempt.n, question: r.question, asked: r.question } }, choices: [{ label: 'I answered it', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }] },
        };
      }
      return buildFailure(task, attempt, policy, r);
    }

    case 'checks_done': {
      if (task.stage !== 'tests') return null;
      const r = event.result;
      if (r.outcome === 'passed') {
        // Prototype skips the review, unless somebody was named to check this change.
        return policy.projectStage === 'prototype' && !policy.secondReview
          ? toMerge(attempt, policy)
          : { stage: 'review', jobs: [{ kind: 'review' }], phase: { phase: 'review' }, events: [], task: {} };
      }
      if (r.outcome === 'failed') {
        const cmd = r.failed?.cmd;
        if (failsOnMainLine(task, policy.redMain, cmd)) return ended(task, attempt, policy, { outcome: 'requeued_red', code: 'requeued_red', params: { cmd }, counted: false });
        return ended(task, attempt, policy, { outcome: 'checks_failed', code: 'checks_failed', params: { cmd, exit: r.failed?.exit ?? undefined }, counted: true });
      }
      if (r.outcome === 'blocked') {
        // One sentence is said about a refused change: tests switched off matter most, then tests removed.
        const block = byImportance(r.blocks ?? [])[0];
        return ended(task, attempt, policy, { outcome: 'guard_blocked', code: 'guard_blocked', params: { rule: block?.rule, path: block?.path === undefined ? undefined : shownPath(block.path) }, counted: true });
      }
      return r.stopped ? stepStopped('tests', attempt) : stepFailed('tests', task, attempt, policy, r.detail ?? 'the checks could not run', undefined, r.cause);
    }

    case 'review_done': {
      if (task.stage !== 'review') return null;
      const r = event.result;
      if (r.outcome === 'limit') {
        const params = limitParams(r.limit);
        return stepAgain('review', attempt, { phase: 'waiting_limit', cause: { code: 'waiting_limit', params } }, { code: 'review_limit', params: { n: attempt.n, ...params } }, 'limit');
      }
      if (r.outcome !== 'ok' || !r.verdict) return r.stopped ? stepStopped('review', attempt) : stepFailed('review', task, attempt, policy, r.detail ?? 'the review did not finish', undefined, r.cause);
      if (r.verdict.pass) return { ...toMerge(attempt, policy), attemptSet: { reviewVerdict: r.verdict } };
      const t = ended(task, attempt, policy, { outcome: 'review_blocked', code: 'review_blocked', params: { blocking: r.verdict.blocking, summary: r.verdict.summary }, counted: true });
      t.attemptSet = { reviewVerdict: r.verdict };
      return t;
    }

    case 'owner_approve':
      // Only a task held for its OK, with the attempt that passed: the merge starts as it would have without the wait.
      if (task.stage !== 'held' || !task.heldForOk) return null;
      return { stage: 'merging', jobs: [{ kind: 'merge' }], phase: { phase: 'merging' }, events: [], task: {} };

    case 'merge_done': {
      if (task.stage !== 'merging') return null;
      const r = event.result;
      if (r.outcome === 'merged' && r.sha) {
        return {
          stage: 'merged', jobs: [], phase: null,
          events: [{ kind: 'merged', text: { code: 'merged', params: { sha: r.sha, n: attempt.n, reviewed: policy.projectStage !== 'prototype' } }, data: { attempt: attempt.n, sha: r.sha } }],
          attemptSet: { headSha: r.sha }, attemptEnd: { outcome: 'merged', counted: true }, task: { mergedSha: r.sha },
        };
      }
      if (r.outcome === 'conflict') return ended(task, attempt, policy, { outcome: 'conflict', code: 'conflict', params: { files: r.files?.map(shownPath).join(', '), base: r.base, why: r.why, detail: r.detail }, counted: true, solo: true });
      return r.stopped ? stepStopped('merging', attempt) : stepFailed('merging', task, attempt, policy, r.detail ?? 'the merge did not finish', undefined, r.cause);
    }

    case 'job_failed':
      if (!RUNNING.includes(task.stage)) return null;
      if (isKeptStage(task.stage)) return stepFailed(task.stage, task, attempt, policy, event.error);
      return ended(task, attempt, policy, { outcome: 'env_failed', code: 'env_failed', params: { detail: event.error }, counted: false });

    case 'lease_lost': {
      if (!RUNNING.includes(task.stage)) return null;
      if (event.restored) {
        // Not a run that failed: it never counts towards the review's retries, which would end it blaming the computer. The
        // tests and the merge end instead: unfinished work of a copy starts over (server/copy-back.ts), so nothing old is merged.
        if (task.stage === 'review') {
          return stepAgain('review', attempt, queuedPhase('review'), { code: 'review_retry', params: { n: attempt.n, detail: 'a safety copy was put back' } }, 'lost');
        }
        return ended(task, attempt, policy, { outcome: 'lost', code: 'lost', params: { lease: event.lease, restored: true }, counted: false });
      }
      const params = { machine: event.machine, machineName: event.machineName, since: event.since, lease: event.lease };
      const asleep: PhaseSpec = { phase: 'asleep', cause: { code: 'asleep', params } };
      if (isKeptStage(task.stage)) return stepFailed(task.stage, task, attempt, policy, 'the computer stopped answering', asleep);
      return ended(task, attempt, policy, { outcome: 'lost', code: 'lost', params, counted: false, phase: asleep });
    }
  }
}
