// The runner protocol: what a machine's runner and the server say to each other (docs/ARCHITECTURE.md section 2).
// Both sides import this file, so they cannot drift. Pure: types and checks, no I/O.
//
// Every call is `/api/runner/...`, made by the runner with its machine token (`vmr_...`). The one exception is `join`,
// which trades a one-time join code for that token. The server never calls the runner.

import type { ProjectChecks } from './check-layers.ts';
import type { Answered } from './start-talk.ts';
import { BISECT_CODES } from './words.ts';

export type Tier = 'small' | 'standard' | 'strong';
export type Effort = 'low' | 'medium' | 'high' | 'max';
export type JobKind = 'build' | 'checks' | 'review' | 'merge' | 'batch' | 'bisect' | 'deploy';
export const JOB_KINDS: readonly JobKind[] = ['build', 'checks', 'review', 'merge', 'batch', 'bisect', 'deploy'];
export type RunState = 'ok' | 'error' | 'limit' | 'timeout' | 'budget' | 'aborted' | 'env_failed';
export type ProjectStage = 'prototype' | 'development' | 'maintained';

/** How often the runner calls heartbeat, and how long a lease lasts without one. */
export const HEARTBEAT_SECONDS = 15;
export const LEASE_SECONDS = 120;
/** The most bytes of job log one piece may hold. The runner cuts to it, the server refuses more (413). */
export const MAX_LOG_CHUNK = 1024 * 1024;
/** The size a job's log may have on the server. The runner holds no more log text of one job in memory. */
export const MAX_LOG_BYTES = 20 * 1024 * 1024;
/** The most events one call may hold. The runner sends a longer list in batches, the server refuses more (400). */
export const MAX_EVENTS = 500;

// ---------- join ----------
/** POST /api/runner/join (no token): the one-time code from "Add a machine". */
export interface JoinRequest { code: string; name: string; os?: string; cores?: number; mem_mb?: number; version?: string }
/** The machine token is shown once; the server keeps only its hash. */
export interface JoinResponse { machine_id: string; token: string }

// ---------- hello and heartbeat ----------
/** What one provider adapter said about itself when the runner started. */
/** `edits`: whether the provider can change files (a build needs it). Left out by an older runner, which means unknown. */
export interface ProviderReport { kind: string; ok: boolean; tech: string; plain: string; edits?: boolean }
/** A job this runner is still working on (hello) or running right now (heartbeat). */
export interface InFlight { job_id: string }

/** POST /api/runner/hello: machine facts, versions, the providers it can use, and what it was doing. */
export interface HelloRequest {
  version: string; os: string; cores: number; mem_mb: number; labels?: string[];
  providers: ProviderReport[];
  in_flight: InFlight[];
  /** Whether this machine keeps the AI inside the project folder. An older runner says nothing. */
  sandbox?: SandboxReport;
}
/** 'on': a working sandbox. 'refuses': Linux without one, where builds and checks are not started. 'open': processes start directly. */
export const SANDBOX_STATES = ['on', 'refuses', 'open'] as const;
export interface SandboxReport { state: (typeof SANDBOX_STATES)[number]; tech: string }
/** The most characters of the sandbox's technical text. The runner cuts to it; the server takes no longer one. */
export const MAX_SANDBOX_TECH = 500;
/** A report in the right shape, or nothing: a bad one is as if it was not sent. */
export function sandboxReport(raw: unknown): SandboxReport | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { state, tech } = raw as Record<string, unknown>;
  const known = SANDBOX_STATES.find((s) => s === state);
  return known && typeof tech === 'string' && tech.length <= MAX_SANDBOX_TECH ? { state: known, tech } : undefined;
}
/**
 * The numbers the owner saved for this computer. The answer to hello always says them; the answer to a heartbeat says them
 * once they are no longer the ones that hello gave. The runner counts its free room against the last ones it heard. An
 * older server sends none, and the runner then keeps the ones it was started with.
 */
export interface MachineSlots { engineer_slots?: number; test_slots?: number }

export interface HelloResponse extends MachineSlots {
  machine_id: string;
  heartbeat_s: number;
  lease_s: number;
  /** Jobs the runner may go on with. Only checks and merge jobs are ever resumed: they are idempotent. */
  resume: string[];
  /** Jobs the runner must drop. Its attempt's commits are kept under refs/attempts. */
  discard: string[];
  /** The server's own absolute data folder, so that a runner on the same computer can hide it. */
  data_folder?: string;
}

/** An attempt whose worktree the runner still has, by the folder's names: the project's key, the task and the attempt's number. */
export interface KeptAttempt { project: string; task_id: string; n: number }
/** The most kept attempts one request names. */
export const MAX_KEPT_ATTEMPTS = 200;

/** POST /api/runner/heartbeat every 15 s: extends the leases of the jobs it is running. */
export interface HeartbeatRequest { running: string[] }
export type Command = { type: 'stop'; job_id: string; why: string };
export interface HeartbeatResponse extends MachineSlots { commands: Command[] }

/**
 * POST /api/runner/worktrees, with each heartbeat when there is something to ask: `kept` names the attempts whose worktrees
 * are on the runner's disk and that no running job uses, and the answer names those that are over.
 */
export interface WorktreesRequest {
  kept: KeptAttempt[];
  /** The ended attempts whose files cannot be removed: all of them, sent only when the list has changed. */
  stuck?: KeptAttempt[];
}
/** A kept attempt that is over: the runner keeps its commits under refs/attempts and removes its worktree and branch. */
export interface DiscardAttempt { project: { key: string; main_branch: string }; task_id: string; n: number }
export interface WorktreesResponse { discard: DiscardAttempt[] }

// ---------- claim ----------
/** POST /api/runner/claim: how many engineers and test runs this runner has room for. */
export interface ClaimRequest { free_engineer_slots: number; free_test_slots: number }
export interface ClaimResponse {
  job: ClaimedJob<JobPayload> | null;
  /** The server's own absolute data folder, so that a runner on the same computer can hide it. */
  data_folder?: string;
}

export interface CheckSpec { cmd: string; expect: string }
export interface ProjectInfo { id: string; key: string; name: string; repo_url: string | null; main_branch: string }
export interface TaskInfo { id: string; title: string; body: string; hint: string | null; checks: CheckSpec[]; files: string[]; allow_test_edits: boolean }
export interface AttemptInfo { id: string; n: number; branch: string }
/** Which provider and strength to use. `kind` is null when the person has none: the runner then uses its own default. */
export interface RoleInfo { provider_kind: string | null; model: string | null; tier: Tier; effort: Effort }

/** How a project's packages are installed (runner/install.ts). The owner sets it; a project without one sends none. */
export interface InstallSpec { cmd: string; /** The longest the command may run: the project's time limit for a check. */ timeout_s: number }
interface PayloadBase { project: ProjectInfo; task: TaskInfo; attempt: AttemptInfo; install?: InstallSpec }
export interface BuildPayload extends PayloadBase { kind: 'build'; role: RoleInfo; last_failure: string | null; max_seconds: number; max_usd: number | null;
  /** The texts of the project's active lessons, newest first. */
  lessons?: string[];
  /** The open promises of the project's plan, in the order of the Plan screen. Left out when there are none. */
  promises?: string[];
  /** What the plan says is not part of the app, in the same order. Left out when there is nothing. */
  not_included?: string[];
  /** The text of the part of the plan that the task was planned for. Left out when there is none or it was dropped. */
  plan_part?: string;
  /** What the owner wrote for the person the job is for. Left out when there is nothing to say. */
  instructions?: string;
  /** The attempt before this one was cut off: go on from the work it kept, when there is some on this machine. */
  resume?: true }
export interface ChecksPayload extends PayloadBase {
  kind: 'checks';
  /** The commit the attempt started from; '' when it is not known. */
  base_sha: string;
  head_sha: string; timeout_s: number;
  /** What the change rules protect (shared/guard.ts): the project's path lists, then the paths this task opens. */
  ownerOnlyGlobs: string[]; protectedGlobs: string[]; testGlobs: string[]; appendOnlyGlobs: string[];
  allowPaths: string[]; ownerAllowPaths: string[];
  /** The project's layers for this stage (shared/check-layers.ts). Absent: only the task's own checks run. */
  layers?: ProjectChecks;
  /** The tests of this attempt ran before and did not finish: the files are put back to `head_sha` first. */
  again?: true;
}
export interface ReviewPayload extends PayloadBase {
  kind: 'review';
  /** The person the work is for: their provider is used and its cost is theirs. null when there is none; left out on a job queued before it was sent. */
  person_id?: string | null;
  role: RoleInfo; base_sha: string; head_sha: string; max_seconds: number; max_usd: number | null;
  /** The texts of the project's active lessons, newest first. */
  lessons?: string[];
  /** The open promises of the project's plan, in the order of the Plan screen. Left out when there are none. */
  promises?: string[];
  /** What the plan says is not part of the app, in the same order. Left out when there is nothing. */
  not_included?: string[];
  /** The text of the part of the plan that the task was planned for. Left out when there is none or it was dropped. */
  plan_part?: string;
  /** What the owner wrote for the person the job is for. Left out when there is nothing to say. */
  instructions?: string;
}
export interface MergePayload extends PayloadBase {
  kind: 'merge'; head_sha: string; project_stage: ProjectStage;
  /** The longest one command may run when the tests run again: the project's limit. Left out on a job queued before it was sent. */
  timeout_s?: number;
}
/**
 * Work for one role outside any attempt: it reads the main line and answers as data. Today that is the product manager's
 * triage of one task. `schema` is the shape of the answer; the server checks the answer in full before it uses any of it.
 */
export interface RolePayload {
  kind: 'role';
  role_name: 'pm' | 'split';
  /** The person the work is for, so that its cost is theirs. null when the project has none. */
  person_id: string | null;
  project: ProjectInfo;
  task: { id: string; title: string };
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
  /** What the owner wrote for the person the job is for. Left out when there is nothing to say. */
  instructions?: string;
}
/**
 * The lead's work: it reads the main line and answers as data (priorities and dependencies among the tasks). It has no task of
 * its own, so this has no `task` field; the prompt holds everything it needs.
 */
export interface LeadPayload {
  kind: 'role';
  role_name: 'lead';
  person_id: string | null;
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
  /** What the owner wrote for the person the job is for. Left out when there is nothing to say. */
  instructions?: string;
}
/**
 * The product manager's planning from the goals: it reads the main line and answers as data (the next tasks). It has no task,
 * so this has no `task` field; the prompt holds everything it needs.
 */
export interface GoalsPayload {
  kind: 'role';
  role_name: 'goals';
  person_id: string | null;
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
  /** What the owner wrote for the person the job is for. Left out when there is nothing to say. */
  instructions?: string;
  /** The open goals the run was asked about: the server compares them with those of a later time. */
  goals: { id: string; title: string }[];
  /** A mark of the plan's open items, compared in the same way. Left out when the project has none. */
  plan_mark?: string;
  /** The parts the run was shown, compared by the server when the answer comes. Left out when there are none. */
  parts?: { id: string; text: string }[];
}
/**
 * The questions before a project exists: what a person with an idea wants to build. There is no repository, no task and no
 * person yet, so the runner works in an empty folder of its own. The prompt holds everything the run needs.
 */
export interface StartPayload {
  kind: 'role';
  role_name: 'start';
  person_id: null;
  provider_id: string;
  /** `repo_url` may be empty and is never used. */
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
  /** The idea, and the questions answered so far. */
  talk: { idea: string; answered: Answered[] };
}
/** What the owner said about the example screens seen before: the ones liked and not liked, and their own words. */
export interface LooksOpinion {
  liked: { name: string; line: string }[];
  disliked: { name: string; line: string }[];
  note: string;
}
/**
 * Three example screens for an idea, to choose a look from. Like a start job: no repository, task or person, so the runner
 * works in an empty folder of its own, and the prompt holds everything the run needs.
 */
export interface LooksPayload {
  kind: 'role';
  role_name: 'looks';
  person_id: null;
  provider_id: string;
  /** `repo_url` may be empty and is never used. */
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
  /** What was said about earlier looks, or null for the first ones. */
  opinion: LooksOpinion | null;
}
/**
 * A mock to click through, for an idea and the look chosen for it. Like a looks job: no repository, task or person, so the
 * runner works in an empty folder of its own, and the prompt holds everything the run needs.
 */
export interface MockPayload {
  kind: 'role';
  role_name: 'mock';
  person_id: null;
  provider_id: string;
  /** `repo_url` may be empty and is never used. */
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
}
/**
 * The sentences an app must keep, for an idea and what was chosen for it. Like a looks job: no repository, task or person, so
 * the runner works in an empty folder of its own, and the prompt holds everything the run needs.
 */
export interface PromisesPayload {
  kind: 'role';
  role_name: 'promises';
  person_id: null;
  provider_id: string;
  /** `repo_url` may be empty and is never used. */
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
}
/**
 * Reading a project for its setup: a model reads the main line and suggests how to set the project up. There is no task
 * and no person yet. The runner adds measured facts to the prompt, and file text for an AI that cannot open files.
 */
export interface ReadPayload {
  kind: 'role';
  role_name: 'read';
  person_id: null;
  provider_id: string;
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
}
/**
 * The whole test suite on one commit of a project's main line. It has no task, attempt or role, so it counts as a test run
 * for the job slots and needs no provider.
 */
export interface BatchPayload {
  kind: 'batch';
  batch_id: string;
  project: ProjectInfo;
  /** The main-line commit to test. */
  sha: string;
  install?: InstallSpec;
  /** Every one of these is run on its own, so one that fails does not hide the others. */
  checks: CheckSpec[];
  /** The longest one command may run. */
  timeout_s: number;
}
/**
 * Find the task that broke a project's main line and take its change out (KL-019). It has no task, attempt or role, so it
 * counts as a test run for the job slots and needs no provider.
 */
export interface BisectPayload {
  kind: 'bisect';
  project: ProjectInfo;
  /** The last main-line commit whose whole suite passed; null when none is on record. */
  green: string | null;
  /** The main-line commit whose suite failed. */
  red: string;
  /** The recorded moves of the main line from `green` to `red`, oldest first. A move no task made has a null task_id. */
  merged: { task_id: string | null; from: string; sha: string }[];
  /** The commands that failed on the red commit. */
  checks: CheckSpec[];
  install?: InstallSpec;
  /** The longest one command may run. */
  timeout_s: number;
  /**
   * The id of a task whose change may have been taken back out already (its search ended 'revert_unknown'): the job only
   * looks for that revert on the main line. It runs no command and pushes nothing; `green` is null and `merged` empty.
   */
  only_look?: string;
}
/**
 * Ship a green main line (KL-025): one release step on the project's machine. It has no task, attempt or role and needs no
 * provider. The server decides whether to make it and stores what comes back for the next step.
 */
export interface DeployPayload {
  kind: 'deploy';
  project: ProjectInfo;
  /** The main-line commit to release, as a full id. */
  sha: string;
  /** The project's stored deploy settings (see DeployConfig in runner/deploy.ts); the step checks them. */
  config: Record<string, unknown>;
  /** What the last step returned (DeployState in runner/deploy.ts), or null before the first. */
  state: unknown;
  /** The verdict of the whole-suite run the server already has for `sha`. The runner does not run the suite again. */
  suite: 'passed' | 'failed' | 'could_not_run';
}
/**
 * One technical text to be rewritten in plain words. There is no repository and no task: the text is in the prompt. The
 * answer comes back as a RoleJobResult, and the server checks it before it replaces anything.
 */
export interface PlainPayload {
  kind: 'role';
  role_name: 'plain';
  person_id: string | null;
  provider_id: string;
  /** `repo_url` may be empty and is never used. */
  project: ProjectInfo;
  /** The attempt whose text it is. */
  attempt_id: string;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
}
/**
 * A look-around: a person of a checking loop reads the main line and answers with a list. It has no task of its own. An AI that
 * cannot open files is given file text in the prompt by the runner.
 */
export interface LookPayload {
  kind: 'role';
  role_name: 'look';
  person_id: string;
  project: ProjectInfo;
  prompt: string;
  schema: object;
  role: RoleInfo;
  max_seconds: number;
  max_usd: number | null;
  /** What the owner wrote for the person the job is for. Left out when there is nothing to say. */
  instructions?: string;
  /** The paths changed since the person's last look; empty when there is none to go by. */
  files: string[];
}
export type JobPayload = LookPayload | BuildPayload | ChecksPayload | ReviewPayload | MergePayload | RolePayload | LeadPayload | GoalsPayload | StartPayload | LooksPayload | MockPayload | PromisesPayload | ReadPayload | PlainPayload | BatchPayload | BisectPayload | DeployPayload;

/**
 * Where a provider is and how to get in, for a build, review or role job whose provider needs it. Added when the job is
 * handed out and never stored with the job: the key stays out of the database.
 */
export interface ProviderConnection { base_url?: string; api_key?: string }
/**
 * A job as handed out. P is what the job may be: by default every kind the server hands out today, which is all but the lead, goals, look-around, start, looks, mock, promises, read, plain, batch, bisect and deploy jobs (the lead, the goals planning, the look-around, the start questions, the example screens, the mock, the promises, the reading of a project and the plain-words job have no task).
 * Reading `payload.task` stays safe on the default. The runner reads it as ClaimedJob<JobPayload>, since it can be handed any kind.
 */
export interface ClaimedJob<P extends JobPayload = Exclude<JobPayload, BatchPayload | BisectPayload | DeployPayload | LeadPayload | GoalsPayload | LookPayload | StartPayload | LooksPayload | MockPayload | PromisesPayload | ReadPayload | PlainPayload>> { id: string; lease_until: number; payload: P; connection?: ProviderConnection }

// ---------- results ----------
/**
 * Why the tests or the install could not run, or why a build, a test run or a review could not get the code. The plain
 * wording of the failure is chosen by it (shared/words-attempts.ts).
 */
export const NOT_RUN_CAUSES = ['memory', 'shutdown', 'too_long', 'no_start', 'no_sandbox', 'packages', 'code_not_fetched'] as const;
export type NotRunCause = (typeof NOT_RUN_CAUSES)[number];
/**
 * A merge can also fail because the server the code is pushed to refused it, with nobody else having changed the main line,
 * because other changes kept reaching the main line, or because that server did not answer or did not let this computer in.
 */
export const MERGE_CAUSES = [...NOT_RUN_CAUSES, 'push_refused', 'main_moving', 'code_unreachable'] as const;
export type MergeCause = (typeof MERGE_CAUSES)[number];
/**
 * Why an attempt that was asked to go on from kept work started from the beginning: the work does not fit on the main line
 * any more, nothing is kept on this computer (or it is too old), it holds nothing the main line does not already have, or
 * it could not be put back for another reason.
 */
export const CLEAN_STARTS = ['conflict', 'nothing_kept', 'already_there', 'failed'] as const;
export type CleanStart = (typeof CLEAN_STARTS)[number];
export interface BuildResult {
  outcome: 'ok' | 'no_change' | 'needs_you' | 'limit' | 'error' | 'timeout' | 'budget' | 'aborted' | 'env_failed';
  head_sha?: string; base_sha?: string; files_changed: string[];
  /** needs_you: the question for the owner. */
  question?: string;
  /** limit: which limit, and when it lifts (epoch ms). */
  limit?: { window: string; resets_at?: number; tech: string };
  detail?: string;
  /** The run started with the unfinished work of the attempt before it in its files. */
  resumed?: true;
  /** The server asked for that work, and the run started without it. */
  clean_start?: CleanStart;
  /** env_failed: why, when it is one of the known causes: the code could not be got, or the packages not installed. */
  cause?: NotRunCause;
}
/** One change rule the attempt broke. `tech` names the lines that were lost, when some were. */
export interface RuleBlock { rule: string; path?: string; tech: string }
/** The most a blocked result may hold. The runner cuts to this, and the server refuses more. */
export const BLOCK_LIMITS = { count: 50, rule: 60, path: 1000, tech: 4000 } as const;
export interface ChecksResult {
  outcome: 'passed' | 'failed' | 'could_not_run' | 'blocked';
  failed?: { cmd: string; exit: number | null; output_tail: string };
  /** blocked: the change rules the attempt broke. No check was run. */
  blocks?: RuleBlock[];
  detail?: string;
  /** could_not_run: the runner was told to stop, so this run says nothing about the computer either. */
  stopped?: true;
  /** could_not_run: why, when it is one of the known causes. */
  cause?: NotRunCause;
}
export interface Finding { severity: 'blocking' | 'follow_up'; text: string; path?: string }
/** What the reviewer says. A change with any blocking finding does not pass. */
export interface ReviewVerdict { pass: boolean; blocking: number; findings: Finding[]; summary: string }
export interface ReviewResult {
  outcome: 'ok' | 'limit' | 'error' | 'env_failed';
  verdict?: ReviewVerdict;
  limit?: { window: string; resets_at?: number; tech: string };
  detail?: string;
  /** error or env_failed: the runner was told to stop. */
  stopped?: true;
  /** env_failed: why, when it is one of the known causes. */
  cause?: NotRunCause;
}
export interface MergeResult {
  outcome: 'merged' | 'conflict' | 'error';
  /** merged: the commit that is now the tip of the main line. */
  sha?: string; files?: string[]; base?: string; detail?: string;
  /** conflict, when no files clashed: the checks failed on the combined commit, or the change had been taken back out. */
  why?: MergeWhy;
  /** conflict with `why` 'checks': the command that failed there. */
  failed?: ChecksResult['failed'];
  /** error: the runner was told to stop. */
  stopped?: true;
  /** error: why the merge did not finish, when it is one of the known causes. */
  cause?: MergeCause;
}
/** Why a merge was sent back when no files clashed. */
export const MERGE_WHYS = ['checks', 'taken_out'] as const;
export type MergeWhy = (typeof MERGE_WHYS)[number];
/** The most a role's answer may hold, as text: a longer one is refused at the boundary. */
export const ROLE_ANSWER_MAX_CHARS = 200_000;
/**
 * What a role job reports. `ok`: it answered, and `answer` is that data, as it came (the server checks it). `error`: the
 * run gave no usable answer. `limit` and `env_failed` are failures of the provider's plan or of the machine, not of the answer.
 */
export interface RoleJobResult {
  outcome: 'ok' | 'limit' | 'error' | 'env_failed';
  answer?: unknown;
  limit?: { window: string; resets_at?: number; tech: string };
  detail?: string;
}
/**
 * What a batch job reports. `green`: every command passed. `red`: `failures` names every command that failed, with what it
 * expected and how it ended (`exit` is null when it left no exit code). `not_run`: nothing can be said about the code
 * (a command could not start or ran too long, the job was stopped, the commit is not on the remote, or there are no checks).
 */
export interface BatchFailure { cmd: string; expect: string; exit: number | null }
export interface BatchResult {
  outcome: 'green' | 'red' | 'not_run';
  failures?: BatchFailure[];
  detail?: string;
}
/** The most failing commands a batch result may name. */
export const BATCH_FAILURES_MAX = 500;
/**
 * What a bisect job reports. `done`: it looked, and `outcomes` says what happened, in order (the last one says how it ended).
 * The plain wording of a code is not sent: the server takes it from shared/words.ts. `not_run`: nothing was looked at
 * (no checks, the repository could not be reached, the commits are not there, or the job was stopped).
 */
export type BisectJobResult =
  | {
    outcome: 'done';
    culprit: string | null;
    revert_sha: string | null;
    suspects: string[];
    outcomes: { code: string; tech: string }[];
    failed?: { cmd: string; exit: number | null; output_tail: string };
  }
  | { outcome: 'not_run'; detail: string };
/** The most a bisect result may list. */
export const BISECT_LIST_MAX = 5000;
export const BISECT_OUTCOMES_MAX = 50;
/**
 * What a deploy job reports. `done`: one step ran; `state` is what the next step is given and `outcomes` is what happened
 * (possibly nothing, when there was nothing to do), each with both wordings. `not_run`: no step ran (the commit is not
 * valid, the repository could not be reached, or the job was stopped).
 */
export type DeployJobResult =
  | { outcome: 'done'; state: unknown; outcomes: { code: string; tech: string; plain: string }[] }
  | { outcome: 'not_run'; detail: string };
/** Every way a deploy step can end (DeployCode in runner/deploy.ts). */
export const DEPLOY_CODES = [
  'deploy_bad_settings', 'deploy_commit_unreadable', 'deploy_tests_not_run', 'deploy_tests_failed',
  'deploy_push_refused', 'deploy_sent', 'deploy_live', 'deploy_overdue',
  'deploy_script_missing', 'deploy_snapshot_failed', 'deploy_done', 'deploy_branches_not_moved', 'deploy_branches_moved',
  'deploy_rolled_back', 'deploy_server_refused', 'deploy_failed', 'deploy_no_result', 'deploy_snapshots_kept',
] as const;
/** The most a deploy result may list, and the largest state it may carry. */
export const DEPLOY_OUTCOMES_MAX = 50;
export const DEPLOY_STATE_MAX_CHARS = 20000;
export type JobResult = BuildResult | ChecksResult | ReviewResult | MergeResult | RoleJobResult | BatchResult | BisectJobResult | DeployJobResult;

/** POST /api/runner/jobs/:id/finish. A second finish for the same job is ignored. `error`: the runner itself failed. */
export type FinishRequest = { result: JobResult } | { error: string };
export interface FinishResponse { ok: true; ignored: boolean }

// ---------- events and log ----------
export type ModelRunRole = 'build' | 'review' | 'pm' | 'lead' | 'look';
export interface ModelRunReport {
  role: ModelRunRole;
  provider_kind: string | null; model_id: string | null; effort: string | null;
  started_at: number; ended_at: number;
  cost_usd: number | null; cost_estimated: boolean;
  tokens_in: number; tokens_out: number; tokens_cache: number | null;
  state: RunState;
  /** The usage figures the provider showed during the run, at most MAX_LIMITS_PER_RUN. Absent when it showed none. */
  limits?: LimitReport[];
}
export interface LimitReport { window: 'five_hour' | 'week'; used_pct: number; resets_at?: number }
export const MAX_LIMITS_PER_RUN = 10;
export interface CheckRunReport {
  layer: 'static' | 'own' | 'affected' | 'full';
  cmd: string; tree_sha: string | null; exit: number | null; ok: boolean;
  cached: boolean; flaky: boolean; queued_ms: number | null; duration_ms: number;
}
/** One thing the runner reports during a job. `id` is a uuid made by the runner, so a replay changes nothing. */
export type RunnerEvent =
  | { id: string; kind: 'model_run'; data: ModelRunReport }
  | { id: string; kind: 'check_run'; data: CheckRunReport }
  | { id: string; kind: 'progress'; data: { text: string } };
/** POST /api/runner/jobs/:id/events (batched). */
export interface EventsRequest { events: RunnerEvent[] }
export interface EventsResponse { ok: true; stored: number }
/** PUT /api/runner/jobs/:id/log?offset=N with the text as the body. `size` is the log's length in bytes after the call. */
export interface LogResponse { ok: true; size: number }

// ---------- the checks the server makes at the boundary ----------
export type Problem = { ok: false; problem: string };
export type Parsed<T> = { ok: true; value: T } | Problem;
const bad = (problem: string): Problem => ({ ok: false, problem });

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max = 20000): v is string => typeof v === 'string' && v.length <= max;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const strList = (v: unknown, max = 5000): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => str(x, 1000));
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
/** An id the runner makes (uuid) or the server hands out: short, with no path characters. */
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const BUILD_OUTCOMES = ['ok', 'no_change', 'needs_you', 'limit', 'error', 'timeout', 'budget', 'aborted', 'env_failed'] as const;
const SHA = /^[0-9a-f]{7,64}$/;

function parseLimit(v: unknown): { window: string; resets_at?: number; tech: string } | undefined | Problem {
  if (v === undefined) return undefined;
  if (!isObj(v) || !str(v.window, 40) || !str(v.tech, 2000) || (v.resets_at !== undefined && !num(v.resets_at))) return bad('The limit information is not in the right shape.');
  return { window: v.window, tech: v.tech, ...(v.resets_at !== undefined ? { resets_at: v.resets_at as number } : {}) };
}
const isProblem = (v: unknown): v is Problem => isObj(v) && v.ok === false && typeof v.problem === 'string';

/** The command that failed, with its exit code and the end of its output; undefined when it is not in that shape. */
function parseFailed(f: unknown): { cmd: string; exit: number | null; output_tail: string } | undefined {
  if (!isObj(f) || !str(f.cmd, 4000) || !(f.exit === null || num(f.exit)) || !str(f.output_tail ?? '', 20000)) return undefined;
  return { cmd: f.cmd, exit: f.exit as number | null, output_tail: (f.output_tail as string | undefined) ?? '' };
}

/** Checks the result a runner sends for a job of this kind, and returns only the fields the server knows. */
export function parseResult(kind: JobKind | 'role', raw: unknown): Parsed<JobResult> {
  if (!isObj(raw)) return bad('The result must be an object.');
  if (kind === 'role') {
    if (!oneOf(raw.outcome, ['ok', 'limit', 'error', 'env_failed'] as const)) return bad('The result of this role has an unknown outcome.');
    if (raw.detail !== undefined && !str(raw.detail, 4000)) return bad('The detail must be text.');
    const limit = parseLimit(raw.limit);
    if (isProblem(limit)) return limit;
    // The answer is whatever the model said. It may be of any shape: the server judges it, and a bad one is a refused answer, not a bad result.
    let size = 0;
    try { size = raw.answer === undefined ? 0 : (JSON.stringify(raw.answer) ?? '').length; } catch { return bad('The answer must be data that can be written as JSON.'); }
    if (size > ROLE_ANSWER_MAX_CHARS) return bad(`The answer is too long: at most ${ROLE_ANSWER_MAX_CHARS.toLocaleString('en-US')} characters are kept.`);
    const value: RoleJobResult = { outcome: raw.outcome };
    if (raw.answer !== undefined) value.answer = raw.answer;
    if (raw.detail !== undefined) value.detail = raw.detail as string;
    if (limit) value.limit = limit;
    return { ok: true, value };
  }
  if (kind === 'bisect') {
    if (!oneOf(raw.outcome, ['done', 'not_run'] as const)) return bad('The bisect result has an unknown outcome.');
    if (raw.outcome === 'not_run') {
      if (!str(raw.detail, 4000)) return bad('A bisect that was not run must say why, as text.');
      return { ok: true, value: { outcome: 'not_run', detail: raw.detail } };
    }
    const task = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 200;
    if (raw.culprit !== null && !task(raw.culprit)) return bad('The culprit must be a task id or null.');
    if (raw.revert_sha !== null && !(str(raw.revert_sha, 64) && SHA.test(raw.revert_sha))) return bad('The revert has a commit that is not a commit id.');
    if (!Array.isArray(raw.suspects) || raw.suspects.length > BISECT_LIST_MAX || !raw.suspects.every(task)) return bad('The suspects must be a list of task ids.');
    const list = raw.outcomes;
    if (!Array.isArray(list) || list.length === 0 || list.length > BISECT_OUTCOMES_MAX) return bad(`A bisect that ran must say what happened, in 1 to ${BISECT_OUTCOMES_MAX} steps.`);
    const outcomes: { code: string; tech: string }[] = [];
    for (const o of list) {
      if (!isObj(o) || !str(o.code, 100) || !o.code || !str(o.tech, 4000)) return bad('Each step must have a code and a technical wording, as text.');
      if (!(BISECT_CODES as readonly string[]).includes(o.code)) return bad('A step of the bisect has an unknown way of ending.');
      outcomes.push({ code: o.code, tech: o.tech });
    }
    const value: BisectJobResult = { outcome: 'done', culprit: raw.culprit as string | null, revert_sha: raw.revert_sha as string | null, suspects: raw.suspects as string[], outcomes };
    if (raw.failed !== undefined) {
      const f = raw.failed;
      if (!isObj(f) || !str(f.cmd, 4000) || !(f.exit === null || num(f.exit)) || !str(f.output_tail ?? '', 20000)) return bad('The failed command must have its text, its exit code and the end of its output.');
      value.failed = { cmd: f.cmd, exit: f.exit as number | null, output_tail: (f.output_tail as string | undefined) ?? '' };
    }
    return { ok: true, value };
  }
  if (kind === 'deploy') {
    if (!oneOf(raw.outcome, ['done', 'not_run'] as const)) return bad('The deploy result has an unknown outcome.');
    if (raw.outcome === 'not_run') {
      if (!str(raw.detail, 4000)) return bad('A deploy that was not run must say why, as text.');
      return { ok: true, value: { outcome: 'not_run', detail: raw.detail } };
    }
    const list = raw.outcomes;
    if (!Array.isArray(list) || list.length > DEPLOY_OUTCOMES_MAX) return bad(`A deploy that ran must list what happened, up to ${DEPLOY_OUTCOMES_MAX} steps.`);
    const outcomes: { code: string; tech: string; plain: string }[] = [];
    for (const o of list) {
      if (!isObj(o) || !str(o.code, 100) || !o.code || !str(o.tech, 4000) || !str(o.plain, 4000)) return bad('Each step must have a code, a technical wording and a plain wording, as text.');
      if (!(DEPLOY_CODES as readonly string[]).includes(o.code)) return bad('A step of the deploy has an unknown way of ending.');
      outcomes.push({ code: o.code, tech: o.tech, plain: o.plain });
    }
    let size = 0;
    try { size = raw.state === undefined ? 0 : (JSON.stringify(raw.state) ?? '').length; } catch { return bad('The state must be data that can be written as JSON.'); }
    if (size > DEPLOY_STATE_MAX_CHARS) return bad(`The state is too long: at most ${DEPLOY_STATE_MAX_CHARS.toLocaleString('en-US')} characters are kept.`);
    return { ok: true, value: { outcome: 'done', state: raw.state === undefined ? null : raw.state, outcomes } };
  }
  if (kind === 'batch') {
    if (!oneOf(raw.outcome, ['green', 'red', 'not_run'] as const)) return bad('The batch result has an unknown outcome.');
    if (raw.detail !== undefined && !str(raw.detail, 4000)) return bad('The detail must be text.');
    const value: BatchResult = { outcome: raw.outcome };
    if (raw.detail !== undefined) value.detail = raw.detail as string;
    if (raw.outcome === 'red') {
      const list = raw.failures;
      if (!Array.isArray(list) || list.length === 0 || list.length > BATCH_FAILURES_MAX) return bad(`A red batch must name the commands that failed, from 1 to ${BATCH_FAILURES_MAX} of them.`);
      value.failures = [];
      for (const f of list) {
        if (!isObj(f) || !str(f.cmd, 4000) || !f.cmd || !str(f.expect, 4000) || !f.expect || !(f.exit === null || num(f.exit))) return bad('A failed command must have its text, what it expected and its exit code.');
        value.failures.push({ cmd: f.cmd, expect: f.expect, exit: f.exit as number | null });
      }
    }
    return { ok: true, value };
  }
  if (kind === 'build') {
    if (!oneOf(raw.outcome, BUILD_OUTCOMES)) return bad('The build result has an unknown outcome.');
    if (!strList(raw.files_changed ?? [])) return bad('The build result must list the files changed as text.');
    if (raw.head_sha !== undefined && !(str(raw.head_sha, 64) && SHA.test(raw.head_sha))) return bad('The build result has a commit that is not a commit id.');
    if (raw.base_sha !== undefined && !(str(raw.base_sha, 64) && SHA.test(raw.base_sha))) return bad('The build result has a base that is not a commit id.');
    if (raw.outcome === 'ok' && !raw.head_sha) return bad('A build that succeeded must name the commit it made.');
    if (raw.question !== undefined && !str(raw.question, 4000)) return bad('The question must be text.');
    if (raw.detail !== undefined && !str(raw.detail, 4000)) return bad('The detail must be text.');
    const limit = parseLimit(raw.limit);
    if (isProblem(limit)) return limit;
    const value: BuildResult = { outcome: raw.outcome, files_changed: (raw.files_changed as string[] | undefined) ?? [] };
    if (raw.head_sha) value.head_sha = raw.head_sha as string;
    if (raw.base_sha) value.base_sha = raw.base_sha as string;
    if (raw.question !== undefined) value.question = raw.question as string;
    if (raw.detail !== undefined) value.detail = raw.detail as string;
    if (limit) value.limit = limit;
    if (raw.resumed === true) value.resumed = true;
    // As with the cause below: one this server does not know is left out.
    if (oneOf(raw.clean_start, CLEAN_STARTS)) value.clean_start = raw.clean_start;
    // A cause this server does not know is left out, not refused: the runner may be older or newer.
    if (oneOf(raw.cause, NOT_RUN_CAUSES)) value.cause = raw.cause;
    return { ok: true, value };
  }
  if (kind === 'checks') {
    if (!oneOf(raw.outcome, ['passed', 'failed', 'could_not_run', 'blocked'] as const)) return bad('The checks result has an unknown outcome.');
    if (raw.detail !== undefined && !str(raw.detail, 4000)) return bad('The detail must be text.');
    const value: ChecksResult = { outcome: raw.outcome };
    if (raw.detail !== undefined) value.detail = raw.detail as string;
    if (raw.stopped === true && raw.outcome === 'could_not_run') value.stopped = true;
    if (oneOf(raw.cause, NOT_RUN_CAUSES)) value.cause = raw.cause;
    if (raw.outcome === 'failed') {
      const failed = parseFailed(raw.failed);
      if (!failed) return bad('A failed check must say which command failed, its exit code and the end of its output.');
      value.failed = failed;
    }
    if (raw.outcome === 'blocked') {
      if (!Array.isArray(raw.blocks) || raw.blocks.length === 0 || raw.blocks.length > BLOCK_LIMITS.count) return bad(`A blocked change must say which rules it broke, from 1 to ${BLOCK_LIMITS.count} of them.`);
      value.blocks = [];
      for (const b of raw.blocks) {
        if (!isObj(b) || !str(b.rule, BLOCK_LIMITS.rule) || !b.rule || !str(b.tech, BLOCK_LIMITS.tech) || !b.tech || (b.path !== undefined && !str(b.path, BLOCK_LIMITS.path))) return bad('A broken rule must have its name and text, and its path must be text.');
        value.blocks.push({ rule: b.rule, ...(b.path !== undefined ? { path: b.path as string } : {}), tech: b.tech });
      }
    }
    return { ok: true, value };
  }
  if (kind === 'review') {
    if (!oneOf(raw.outcome, ['ok', 'limit', 'error', 'env_failed'] as const)) return bad('The review result has an unknown outcome.');
    if (raw.detail !== undefined && !str(raw.detail, 4000)) return bad('The detail must be text.');
    const limit = parseLimit(raw.limit);
    if (isProblem(limit)) return limit;
    const value: ReviewResult = { outcome: raw.outcome };
    if (raw.detail !== undefined) value.detail = raw.detail as string;
    if (raw.stopped === true && (raw.outcome === 'error' || raw.outcome === 'env_failed')) value.stopped = true;
    if (oneOf(raw.cause, NOT_RUN_CAUSES)) value.cause = raw.cause;
    if (limit) value.limit = limit;
    if (raw.outcome === 'ok') {
      const v = raw.verdict;
      if (!isObj(v) || typeof v.pass !== 'boolean' || !str(v.summary ?? '', 4000) || !Array.isArray(v.findings) || v.findings.length > 200) return bad('A review that finished must carry its verdict: pass or not, a summary and the findings.');
      const findings: Finding[] = [];
      for (const f of v.findings) {
        if (!isObj(f) || !oneOf(f.severity, ['blocking', 'follow_up'] as const) || !str(f.text, 4000) || (f.path !== undefined && !str(f.path, 1000))) return bad('A finding must have a severity (blocking or follow_up) and text.');
        findings.push({ severity: f.severity, text: f.text, ...(f.path !== undefined ? { path: f.path as string } : {}) });
      }
      // The server counts the blocking findings itself: the verdict cannot say "pass" and hold a blocker.
      const blocking = findings.filter((f) => f.severity === 'blocking').length;
      value.verdict = { pass: v.pass === true && blocking === 0, blocking, findings, summary: (v.summary as string | undefined) ?? '' };
    }
    return { ok: true, value };
  }
  if (!oneOf(raw.outcome, ['merged', 'conflict', 'error'] as const)) return bad('The merge result has an unknown outcome.');
  if (raw.sha !== undefined && !(str(raw.sha, 64) && SHA.test(raw.sha))) return bad('The merge result has a commit that is not a commit id.');
  if (raw.outcome === 'merged' && !raw.sha) return bad('A merge that succeeded must name the commit that is now on the main line.');
  if (raw.files !== undefined && !strList(raw.files)) return bad('The files must be a list of text.');
  if ((raw.base !== undefined && !str(raw.base, 200)) || (raw.detail !== undefined && !str(raw.detail, 4000))) return bad('The base and detail must be text.');
  const value: MergeResult = { outcome: raw.outcome };
  for (const k of ['sha', 'base', 'detail'] as const) if (raw[k] !== undefined) value[k] = raw[k] as string;
  if (raw.files !== undefined) value.files = raw.files as string[];
  if (raw.stopped === true && raw.outcome === 'error') value.stopped = true;
  if (oneOf(raw.cause, MERGE_CAUSES)) value.cause = raw.cause;
  // Both only add to what is told: one that is unknown or malformed is left out, so an older or newer runner still works.
  if (raw.outcome === 'conflict') {
    if (oneOf(raw.why, MERGE_WHYS)) value.why = raw.why;
    const failed = parseFailed(raw.failed);
    if (failed) value.failed = failed;
  }
  return { ok: true, value };
}

/** Checks one event of a batch. */
export function parseEvent(raw: unknown): Parsed<RunnerEvent> {
  if (!isObj(raw) || typeof raw.id !== 'string' || !SAFE_ID.test(raw.id)) return bad('Every event needs an id of its own (a uuid), so that sending it twice changes nothing.');
  const d = raw.data;
  if (!isObj(d)) return bad('Every event needs data.');
  if (raw.kind === 'progress') return str(d.text, 4000) ? { ok: true, value: { id: raw.id, kind: 'progress', data: { text: d.text } } } : bad('A progress event needs text.');
  if (raw.kind === 'model_run') {
    const okTimes = num(d.started_at) && num(d.ended_at);
    const okUsage = num(d.tokens_in) && num(d.tokens_out) && (d.tokens_cache === null || d.tokens_cache === undefined || num(d.tokens_cache)) && (d.cost_usd === null || d.cost_usd === undefined || num(d.cost_usd));
    const okText = [d.provider_kind, d.model_id, d.effort].every((x) => x === null || x === undefined || str(x, 200));
    let limits: LimitReport[] | undefined;
    if (d.limits !== undefined) {
      const list = d.limits;
      const okLimits = Array.isArray(list) && list.length <= MAX_LIMITS_PER_RUN && list.every((l) => isObj(l) && oneOf(l.window, ['five_hour', 'week'] as const)
        && num(l.used_pct) && l.used_pct >= 0 && (l.resets_at === undefined || num(l.resets_at)));
      if (!okLimits) return bad(`The usage figures are not in the right shape. Send at most ${MAX_LIMITS_PER_RUN}, each with a window, a percent used and, if known, a reset time.`);
      limits = (list as LimitReport[]).map((l) => ({ window: l.window, used_pct: l.used_pct, ...(l.resets_at !== undefined ? { resets_at: l.resets_at } : {}) }));
    }
    if (!oneOf(d.role, ['build', 'review', 'pm', 'lead', 'look'] as const) || !okTimes || !okUsage || !okText || typeof d.cost_estimated !== 'boolean' || !oneOf(d.state, ['ok', 'error', 'limit', 'timeout', 'budget', 'aborted', 'env_failed'] as const)) return bad('The model run is not in the right shape.');
    return { ok: true, value: { id: raw.id, kind: 'model_run', data: {
      role: d.role, provider_kind: (d.provider_kind as string | null | undefined) ?? null, model_id: (d.model_id as string | null | undefined) ?? null, effort: (d.effort as string | null | undefined) ?? null,
      started_at: d.started_at as number, ended_at: d.ended_at as number, cost_usd: (d.cost_usd as number | null | undefined) ?? null, cost_estimated: d.cost_estimated,
      tokens_in: d.tokens_in as number, tokens_out: d.tokens_out as number, tokens_cache: (d.tokens_cache as number | null | undefined) ?? null, state: d.state,
      ...(limits ? { limits } : {}),
    } } };
  }
  if (raw.kind === 'check_run') {
    const nullableNum = (x: unknown) => x === null || x === undefined || num(x);
    if (!oneOf(d.layer, ['static', 'own', 'affected', 'full'] as const) || !str(d.cmd, 4000) || !(d.tree_sha === null || d.tree_sha === undefined || str(d.tree_sha, 64)) || !nullableNum(d.exit) || typeof d.ok !== 'boolean'
      || !nullableNum(d.queued_ms) || !num(d.duration_ms)) return bad('The check run is not in the right shape.');
    return { ok: true, value: { id: raw.id, kind: 'check_run', data: {
      layer: d.layer, cmd: d.cmd, tree_sha: (d.tree_sha as string | null | undefined) ?? null, exit: (d.exit as number | null | undefined) ?? null, ok: d.ok,
      cached: d.cached === true, flaky: d.flaky === true, queued_ms: (d.queued_ms as number | null | undefined) ?? null, duration_ms: d.duration_ms as number,
    } } };
  }
  return bad('This kind of event is not known. Update the runner or the server.');
}

/** What a checks job's `expect` may be: `exit0` or `contains:<text>`. */
export function parseExpect(expect: string): { kind: 'exit0' } | { kind: 'contains'; text: string } | null {
  if (expect === 'exit0') return { kind: 'exit0' };
  if (expect.startsWith('contains:') && expect.length > 'contains:'.length) return { kind: 'contains', text: expect.slice('contains:'.length) };
  return null;
}

export function parseJoin(raw: unknown): Parsed<JoinRequest> {
  if (!isObj(raw) || !str(raw.code, 200) || raw.code.length < 8) return bad('Send the join code you were shown.');
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
  if (!name) return bad('Give this machine a name.');
  const n = (v: unknown) => (num(v) && v >= 0 ? Math.round(v) : undefined);
  return { ok: true, value: { code: raw.code, name, os: str(raw.os, 100) ? raw.os as string : undefined, cores: n(raw.cores), mem_mb: n(raw.mem_mb), version: str(raw.version, 100) ? raw.version as string : undefined } };
}

export function parseHello(raw: unknown): Parsed<HelloRequest> {
  if (!isObj(raw)) return bad('Send the machine facts as an object.');
  const n = (v: unknown) => (num(v) && v >= 0 ? Math.round(v) : 0);
  const providers: ProviderReport[] = [];
  for (const p of Array.isArray(raw.providers) ? raw.providers.slice(0, 50) : []) {
    if (!isObj(p) || !str(p.kind, 60) || typeof p.ok !== 'boolean' || !str(p.tech ?? '', 2000) || !str(p.plain ?? '', 2000)) return bad('A provider report needs its kind, whether it works, and both wordings.');
    providers.push({ kind: p.kind, ok: p.ok, tech: (p.tech as string | undefined) ?? '', plain: (p.plain as string | undefined) ?? '', ...(typeof p.edits === 'boolean' ? { edits: p.edits } : {}) });
  }
  const inFlight: InFlight[] = [];
  for (const j of Array.isArray(raw.in_flight) ? raw.in_flight.slice(0, 200) : []) {
    if (!isObj(j) || typeof j.job_id !== 'string' || !SAFE_ID.test(j.job_id)) return bad('A job the runner is working on needs its id.');
    inFlight.push({ job_id: j.job_id });
  }
  const sandbox = sandboxReport(raw.sandbox);
  return { ok: true, value: {
    version: str(raw.version, 100) ? raw.version as string : 'unknown', os: str(raw.os, 100) ? raw.os as string : 'unknown', cores: n(raw.cores), mem_mb: n(raw.mem_mb),
    labels: strList(raw.labels ?? [], 50) ? (raw.labels as string[] | undefined) ?? [] : [], providers, in_flight: inFlight, ...(sandbox ? { sandbox } : {}),
  } };
}

export function parseHeartbeat(raw: unknown): Parsed<HeartbeatRequest> {
  if (!isObj(raw)) return bad('Send the heartbeat as an object.');
  const running = raw.running ?? [];
  if (!Array.isArray(running) || running.length > 200 || !running.every((j) => typeof j === 'string' && SAFE_ID.test(j))) return bad('"running" must list the ids of the jobs being run.');
  return { ok: true, value: { running: running as string[] } };
}

/** A name that is not in the right shape is left out: the server only answers about attempts it can find. */
export function parseWorktrees(raw: unknown): Parsed<WorktreesRequest> {
  if (!isObj(raw) || !Array.isArray(raw.kept)) return bad('"kept" must list the attempts whose files are still on the computer.');
  return { ok: true, value: { kept: attemptList(raw.kept), ...(Array.isArray(raw.stuck) ? { stuck: attemptList(raw.stuck) } : {}) } };
}

function attemptList(raw: unknown[]): KeptAttempt[] {
  const list: KeptAttempt[] = [];
  for (const k of raw.slice(0, MAX_KEPT_ATTEMPTS)) {
    if (isObj(k) && str(k.project, 200) && str(k.task_id, 200) && num(k.n)) list.push({ project: k.project as string, task_id: k.task_id as string, n: k.n as number });
  }
  return list;
}

export function parseClaim(raw: unknown): Parsed<ClaimRequest> {
  if (!isObj(raw)) return bad('Send the free slots as an object.');
  const n = (v: unknown) => (num(v) && v >= 0 ? Math.min(Math.floor(v), 100) : null);
  const e = n(raw.free_engineer_slots), t = n(raw.free_test_slots);
  if (e === null || t === null) return bad('Say how many engineer slots and test slots are free, as numbers.');
  return { ok: true, value: { free_engineer_slots: e, free_test_slots: t } };
}
