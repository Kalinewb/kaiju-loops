// The product manager's split (docs/ARCHITECTURE.md "Retries and escalation"): a task that used up its tries is held with the
// wait `split_waiting` (shared/flow.ts decides that), and this file makes the product manager's split job for it and finishes
// that job. A usable answer cuts the task into smaller ones in one transaction; anything else asks the owner, with the
// same question the cap asks. Built like triage.ts: nothing is stored beyond the jobs, phases and tasks that exist.
//
//  - a task waits for a split while it is held, has no parent and its open wait is `split_waiting`, or what holds the split
//    just now: a usage limit, the loop's pace (also the share it leaves to another loop) or the rest after a failure of the
//    machine. claim.ts writes these on each waiting task, and takes them away again, when a machine asks for work;
//  - at most one split job is open for a project, and a task is split at most once (roles/split.ts `canSplit`);
//  - a usage limit or a failure of the machine is not a try: it writes a wait, and the split is asked for again later.
//
// A finished split job is routed here by server/engine/report.ts (`finishWork`), inside the transaction that ends the job.
//
// A task the owner took for themselves ("Me: the loop leaves it alone") is never given to the product manager, and an answer
// that arrives after the owner took it is not applied: it keeps its wait, which the owner sees as "you do this yourself".
import type { DatabaseSync } from 'node:sqlite';
import { ENV_FAILED_CAP, attemptsQuestion } from '../../shared/flow.ts';
import type { Cause, PhaseSpec } from '../../shared/flow.ts';
import type { RoleJobResult, RolePayload } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import type { WordParams } from '../../shared/words.ts';
import { record } from '../changes.ts';
import { eventRow, getTask, setPhase, writeQuestion } from './apply.ts';
import { attemptFailure, shortFailure } from './attempt-failure.ts';
import type { FailedAttempt } from './attempt-failure.ts';
import type { TaskRow } from './apply.ts';
import type { EngineContext, Outbox } from './context.ts';
import { limitedJobHold, providerHold, providerOfWork, retryHold } from './hold.ts';
import type { Hold } from './hold.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import { latestEndedJob, machineFailedInRow as sharedMachineFailedInRow, openJobs, storedResult } from './machine-failed.ts';
import type { JobRow } from './jobs.ts';
import { jobPriority } from './payload.ts';
import { SPLIT_JOBS, SPLIT_SCHEMA, buildSplitPrompt, readSplit } from './roles/split.ts';
import type { SplitChild, SplitRefusalCode } from './roles/split.ts';
import { PM_MAX_SECONDS, PM_MAX_USD, pmPerson } from './triage.ts';

/**
 * The waits a task shows while it waits for its split: the split itself, a usage limit, a pace wait (also for the share kept
 * for another loop), the owner's own weekly or daily limit and a retry after a failure of the machine. A wait that is
 * missing here would leave its task stuck.
 */
const WAITS = "'split_waiting','waiting_limit','waiting_pace','waiting_reserve','waiting_own_limit','waiting_retry'";
/** The most characters of a part's title that the history line shows. */
const SHOWN_TITLE = 60;
/** The most characters of the last failure that the question's technical wording holds. */
const LAST_FAILURE_CHARS = 500;

type Done = { result: RoleJobResult } | { error: string };

/** The wait of a task for which nothing holds the split. `n` is its number of counted attempts. */
export const splitWaiting = (n: number): PhaseSpec => ({ phase: 'held', cause: { code: 'split_waiting', params: { n } } });

/** How many split jobs of the project are open (queued, or leased to a machine). */
export function openSplitJobs(db: DatabaseSync, projectId: string): number {
  return openJobs(db, projectId, SPLIT_JOBS);
}

/** Is the task waiting for the product manager's split? Held, no parent, and the open wait is one of the split's own. */
export function awaitingSplit(db: DatabaseSync, task: { id: string; stage: string; parent_id?: unknown }): boolean {
  if (task.stage !== 'held' || (task.parent_id !== null && task.parent_id !== undefined)) return false;
  return db.prepare(`SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code IN (${WAITS})`).get(task.id) !== undefined;
}

/**
 * How many split runs of this task ended in a failure of the machine in a row, newest first, since the task was last changed:
 * a job that failed, or ended with env_failed. A usable or refused answer ends the row; a usage limit and a lost lease neither
 * add to it nor end it (the rule is in machine-failed.ts `machineFailedInRow`).
 */
export function splitMachineFailedInRow(db: DatabaseSync, taskId: string): number {
  return sharedMachineFailedInRow(db, taskId, SPLIT_JOBS);
}

/**
 * Until when the task's split waits after a failure of the machine (5 minutes), and what to show meanwhile. A usage limit holds
 * the product manager's provider as a whole, which claim.ts reads from hold.ts; this is only the task's own retry.
 */
export function splitHold(db: DatabaseSync, task: { id: string }, now: number): Hold | undefined {
  const last = latestEndedJob(db, task.id, SPLIT_JOBS);
  if (!last || last.ended_at === null || !(last.state === 'failed' || (last.state === 'done' && last.outcome === 'env_failed'))) return undefined;
  const hold = retryHold(last.ended_at);
  return hold.until > now ? hold : undefined;
}

/**
 * A task `t` that waits for a split that has not begun: held with one of the split's waits, not one the owner keeps, not a
 * part of another task, and none whose split job is open.
 */
const NOT_BEGUN = `t.stage='held' AND t.parent_id IS NULL AND t.assignee_owner=0
    AND EXISTS (SELECT 1 FROM phases p WHERE p.task_id=t.id AND p.ended_at IS NULL AND p.cause_code IN (${WAITS}))
    AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.task_id=t.id AND ${SPLIT_JOBS} AND jobs.state IN ('queued','leased'))`;

/** Is the task held waiting for a split that has not begun? */
export function splitNotBegun(db: DatabaseSync, taskId: string): boolean {
  return db.prepare(`SELECT 1 FROM tasks t WHERE t.id=? AND ${NOT_BEGUN}`).get(taskId) !== undefined;
}

/** Every task of the project whose split has not begun (splitNotBegun), oldest first. */
export function splitWaitingTasks(db: DatabaseSync, projectId: string): TaskRow[] {
  return db.prepare(`SELECT t.* FROM tasks t WHERE t.project_id=? AND ${NOT_BEGUN}
    ORDER BY t.stage_since, t.seq, t.id`).all(projectId) as TaskRow[];
}

/** The oldest task of the project that waits for a split and may be given to the product manager now. */
export function nextSplitTask(db: DatabaseSync, projectId: string, now: number): TaskRow | undefined {
  return splitWaitingTasks(db, projectId).find((t) => splitMachineFailedInRow(db, t.id) < ENV_FAILED_CAP && !splitHold(db, t, now));
}

/**
 * Makes the split job of a task and leases it to the machine at once. The wait the task showed (a limit, a pace wait, a
 * retry) ends with it: the split is under way. Returns null when the task has no such wait any more.
 */
export function startSplitJob(ctx: EngineContext, ob: Outbox, task: TaskRow, machineId: string): JobRow | null {
  const { db } = ctx;
  if (!awaitingSplit(db, task) || task.assignee_owner === 1) return null;
  const prompt = buildSplitPrompt(db, task.id);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(task.project_id) as unknown as RolePayload['project'];
  const pm = pmPerson(db, task.project_id);
  const instructions = personInstructions(db, pm.id);
  const payload: RolePayload = {
    kind: 'role', role_name: 'split', person_id: pm.id, project, task: { id: task.id, title: task.title },
    prompt, schema: SPLIT_SCHEMA, role: pm.role, max_seconds: PM_MAX_SECONDS, max_usd: PM_MAX_USD,
    ...(instructions ? { instructions } : {}),
  };
  const now = ctx.now();
  const id = createJob(db, { kind: 'role', projectId: task.project_id, taskId: task.id, machineId, priority: jobPriority(task), payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  if (setPhase(db, task, splitWaiting(task.attempts_count), now)) ob.add('tasks', project.key);
  return getJob(db, id)!;
}

/** Marks the job as finished for good, with what was refused, so that it is never read again. */
function settle(db: DatabaseSync, jobId: string, refused?: { code: string; tech: string; plain?: string }): void {
  const row = getJob(db, jobId);
  db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ ...storedResult(row?.result), settled: true, ...(refused ? { refused } : {}) }), jobId);
}

/**
 * A split job ended. A usable answer cuts the task up; a refused or unusable answer, or a "cannot be split", asks the owner;
 * a limit or a failure of the machine only writes a wait, and counts for nothing. Call inside the transaction that ended the job.
 */
export function finishSplit(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  const { db } = ctx;
  const fresh = getJob(db, job.id);
  if (storedResult(fresh?.result).settled) return;
  const task = job.task_id ? getTask(db, job.task_id) : undefined;
  // Sorted by hand while the product manager worked (dropped, answered, moved): nothing to write.
  // Taken by the owner meanwhile: the answer is not used, and the task stays theirs.
  if (!task || !awaitingSplit(db, task) || task.assignee_owner === 1) { settle(db, job.id); return; }
  const now = ctx.now();
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(task.project_id) as { key: string };
  const result = 'result' in done ? done.result : undefined;

  if (!result || result.outcome === 'limit' || result.outcome === 'env_failed') {
    // The machine failed ENV_FAILED_CAP times in a row: stop, with a recorded cause, instead of trying for ever.
    const failed = splitMachineFailedInRow(db, task.id);
    const wait: PhaseSpec = result?.outcome !== 'limit' && failed >= ENV_FAILED_CAP
      ? { phase: 'held', cause: { code: 'split_machine_stopped', params: { n: failed } } }
      : waitAfter(db, task, fresh ?? job, result, fresh?.ended_at ?? now);
    const changed = setPhase(db, task, wait, now);
    if (changed) ob.add('tasks', key);
    if (changed && wait.cause?.code === 'split_machine_stopped') {
      // Held tasks are not on the board: the owner is asked, once, when the stop is first made, so that they can try again or drop it.
      const body: Cause = wait.cause;
      writeQuestion(db, { projectId: task.project_id, taskId: task.id, question: attemptsQuestion(body), now });
      eventRow(db, { at: now, projectId: task.project_id, taskId: task.id, actorKind: 'system', actorId: null, kind: 'question', text: body, data: { env_failures: failed, split: 'the machine failed repeatedly' } });
      ob.add('events', key);
      ob.add('questions', key);
    }
    settle(db, job.id);
    return;
  }

  // Any other end is an answer that cannot be used: the provider gave no data, or the data is not a split.
  const read = result.outcome === 'ok' ? readSplit(result.answer) : { ok: false as const, code: 'split_unreadable' as SplitRefusalCode, params: {} as WordParams, why: words('split_unreadable').plain };
  if (read.ok) {
    // Written all or nothing. A part that cannot be written undoes the whole split, and the owner is asked, with the reason said.
    db.exec('SAVEPOINT apply_split');
    try {
      applySplit(ctx, ob, task, key, read.children);
      db.exec('RELEASE apply_split');
      settle(db, job.id);
    } catch (e) {
      db.exec('ROLLBACK TO apply_split');
      db.exec('RELEASE apply_split');
      const detail = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      const failed = words('split_failed', { detail });
      askOwner(ctx, ob, task, key, { code: 'question_cannot_split', params: { n: task.attempts_count, ...lastTry(db, task.id), reason: words('split_failed').plain, detail: failed.tech } }, 'the split could not be written');
      settle(db, job.id, { code: failed.code, tech: failed.tech, plain: failed.plain });
    }
    return;
  }
  const refusal = words(read.code, read.params);
  askOwner(ctx, ob, task, key, { code: 'question_cannot_split', params: { n: task.attempts_count, ...lastTry(db, task.id), reason: read.why, detail: refusal.tech } }, read.code);
  settle(db, job.id, { code: read.code, tech: refusal.tech });
}

/**
 * The wait after a split job that could not run: the limit's own (until its reset, or a quarter of an hour), or a short rest.
 * The limit is the one of the provider the job used (limitedJobHold, which also names an API provider). When the product
 * manager was moved off that provider while the job ran, it holds nothing, and the task waits for its split again.
 */
function waitAfter(db: DatabaseSync, task: TaskRow, job: JobRow, result: RoleJobResult | undefined, ended: number): PhaseSpec {
  if (result?.outcome !== 'limit') return retryHold(ended).phase;
  const payload = JSON.parse(job.payload) as RolePayload & { provider_id?: string };
  const limit = limitedJobHold(db, {
    job_id: job.id, kind: payload.role.provider_kind, person_id: payload.person_id ?? null, provider_id: payload.provider_id ?? null,
    ended_at: ended, resets_at: result.limit?.resets_at ?? null, window: result.limit?.window ?? null,
  });
  const pm = pmPerson(db, task.project_id);
  return providerHold([limit], providerOfWork(db, pm.id, pm.role.provider_kind))?.phase ?? splitWaiting(task.attempts_count);
}

/**
 * The task's latest counted attempt that failed, for the question: `last` is its failure (attempt-failure.ts), short and on one
 * line, for the technical wording, and `last_code` the code it ended with, which the plain wording turns into a sentence.
 * `last_rule` is the change rule a refused try broke, which that sentence names.
 */
function lastTry(db: DatabaseSync, taskId: string): { last?: string; last_code?: string; last_rule?: string } {
  const a = db.prepare('SELECT id, outcome, fail_code, fail_tech, review_verdict FROM attempts WHERE task_id=? AND counted=1 AND fail_tech IS NOT NULL ORDER BY n DESC LIMIT 1')
    .get(taskId) as (FailedAttempt & { fail_code: string | null }) | undefined;
  if (!a) return {};
  const failure = attemptFailure(db, a);
  return {
    last: shortFailure(failure.parts, LAST_FAILURE_CHARS).replace(/\s+/g, ' ').trim(), last_code: a.fail_code ?? undefined,
    ...(a.fail_code === 'guard_blocked' && failure.rule ? { last_rule: failure.rule } : {}),
  };
}

/** The task cannot be split: the owner is asked what the cap asks, and `body` says why the split did not happen. */
function askOwner(ctx: EngineContext, ob: Outbox, task: TaskRow, key: string, body: Cause, why: string): void {
  const { db } = ctx;
  const now = ctx.now();
  setPhase(db, task, { phase: 'held', cause: { code: 'held', params: { why: 'attempts used up' } } }, now);
  writeQuestion(db, { projectId: task.project_id, taskId: task.id, question: attemptsQuestion(body), now });
  eventRow(db, { at: now, projectId: task.project_id, taskId: task.id, actorKind: 'system', actorId: null, kind: 'question', text: body, data: { attempts: task.attempts_count, split: why } });
  ob.add('tasks', key);
  ob.add('events', key);
  ob.add('questions', key);
}

/**
 * Cuts the task up: each part becomes a ready task of the same project with the parent's priority, the next key, its own checks
 * and files; the parent is dropped; one line of history says so. Everything is written or nothing is: the caller's transaction
 * rolls back on any failure.
 *
 * The parts are made by the product manager, so their source is 'pm' and their source_ref names the parent (the table's
 * list of sources has no 'split'). The parent's dependencies pass to every part, and tasks that waited for the parent wait
 * for its parts, so that none of them waits for a task that will never be merged.
 */
function applySplit(ctx: EngineContext, ob: Outbox, parent: TaskRow, key: string, children: SplitChild[]): void {
  const { db } = ctx;
  const now = ctx.now();
  const insert = db.prepare(`INSERT INTO tasks (id, project_id, seq, title, body, kind, source, source_ref, goal_id, parent_id, stage, stage_since, severity, priority, risk,
      allow_test_edits, checks, files, created_at, updated_at) VALUES (?,?,?,?,?,?,'pm',?,?,?,'ready',?,?,?,?,?,?,?,?,?)`);
  let { seq } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM tasks WHERE project_id=?').get(parent.project_id) as { seq: number };
  const ids: string[] = [];
  // Each part builds what the whole task was to build of the plan.
  const samePlanItem = db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) SELECT ?, plan_item_id FROM task_plan_items WHERE task_id=?');
  for (const c of children) {
    const id = `${key}-${seq}`;
    insert.run(id, parent.project_id, seq, c.title, c.body, parent.kind, parent.id, String(parent.goal_id ?? '') || null, parent.id, now, String(parent.severity ?? '') || null, parent.priority, String(parent.risk ?? '') || null,
      Number(parent.allow_test_edits ?? 0), JSON.stringify(c.checks), JSON.stringify(c.files), now, now);
    samePlanItem.run(id, parent.id);
    setPhase(db, { id, project_id: parent.project_id }, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, now);
    record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: id, before: null, after: getTask(db, id) as Record<string, unknown> });
    ids.push(id);
    seq++;
  }

  const deps = (db.prepare('SELECT dep_id FROM task_deps WHERE task_id=?').all(parent.id) as { dep_id: string }[]).map((d) => d.dep_id);
  const dependents = (db.prepare('SELECT task_id FROM task_deps WHERE dep_id=?').all(parent.id) as { task_id: string }[]).map((d) => d.task_id);
  const link = db.prepare('INSERT OR IGNORE INTO task_deps (task_id, dep_id) VALUES (?,?)');
  for (const id of ids) {
    for (const dep of deps) link.run(id, dep);
    for (const t of dependents) link.run(t, id);
  }
  db.prepare('DELETE FROM task_deps WHERE dep_id=?').run(parent.id);

  db.prepare("UPDATE tasks SET stage='dropped', stage_since=?, updated_at=? WHERE id=?").run(now, now, parent.id);
  setPhase(db, parent, null, now);
  const titles = children.map((c) => `"${c.title.replaceAll('"', "'").slice(0, SHOWN_TITLE)}"`).join(', ');
  eventRow(db, {
    at: now, projectId: parent.project_id, taskId: parent.id, actorKind: 'system', actorId: null, kind: 'split',
    text: { code: 'split_done', params: { keys: ids.join(', '), n: parent.attempts_count, parts: ids.length, titles } },
    data: { children: ids, attempts: parent.attempts_count },
  });
  record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: parent.id, before: parent as Record<string, unknown>, after: getTask(db, parent.id) as Record<string, unknown> });
  ob.add('tasks', key);
  ob.add('events', key);
}
