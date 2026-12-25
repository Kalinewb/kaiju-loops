// Applies what shared/flow.ts decided: the task, its attempt, its phases, the events, the question and the next jobs,
// all in one transaction, with a line in the undo log. The stream is told only after the transaction has committed.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { needsApproval, readApprovals } from '../../shared/approvals.ts';
import { KEPT_STEPS, isKeptStage, next } from '../../shared/flow.ts';
import type { Cause, FlowEvent, PhaseSpec, QuestionSpec, RedMain, Stage, Transition } from '../../shared/flow.ts';
import type { Risk } from '../../shared/risk.ts';
import type { ProjectStage, Tier } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import { storedList } from './stored-list.ts';
import { record } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from './context.ts';
import { Outbox } from './context.ts';
import { createJob } from './jobs.ts';
import { insertEvent } from './system-event.ts';
import { neededWhileRed } from './red-line.ts';
import { WORK_JOBS, builtBySql } from './project-loops.ts';
import { createFollowUpTasks } from './review-followups.ts';
import { assessAttempt, buildPayload, countLessonsUsed, jobPriority } from './payload.ts';
import { secondPerson } from './assign.ts';
import { keptHold, stepRunsFailed } from './hold.ts';
import { engineerRan, foundBefore } from './resume.ts';
import { refreshTestWaits } from './queue.ts';
import { canSplit } from './roles/split.ts';
import { standsStill } from './sample-projects.ts';

export interface TaskRow {
  id: string; project_id: string; seq: number; title: string; kind: string; stage: Stage; stage_since: number; attempts_count: number; solo: number;
  priority: string; model_tier: Tier | null; assignee_person_id: string | null;
  [key: string]: unknown;
}
interface AttemptRow { id: string; n: number; machine_id: string | null; ended_at: number | null; files_changed: string; review_verdict: string | null }

const cause = (c: Cause) => words(c.code, c.params);
/** The four columns of one recorded text. A plain text always exists: it is written from the template at once. */
function tp(c: Cause | null | undefined): [string | null, string | null, string | null, string | null] {
  if (!c) return [null, null, null, null];
  const w = cause(c);
  return [w.code, w.tech, w.plain, 'template'];
}

/**
 * How many attempts in a row, newest first, ended env_failed. The row ends at a counted attempt and at the latest question
 * asked about the task; limits, lost leases, stops and other uncounted ends neither add to it nor reset it.
 */
export function envFailedInRow(db: DatabaseSync, taskId: string): number {
  const q = db.prepare('SELECT MAX(created_at) AS at FROM questions WHERE task_id=?').get(taskId) as { at: number | null };
  const rows = db.prepare('SELECT outcome, counted FROM attempts WHERE task_id=? AND ended_at IS NOT NULL AND ended_at > ? ORDER BY n DESC')
    .all(taskId, q.at ?? -1) as { outcome: string | null; counted: number }[];
  let n = 0;
  for (const r of rows) {
    if (r.counted === 1) break;
    if (r.outcome === 'env_failed') n++;
  }
  return n;
}

/** The red main line's facts for the state machine: the project's own stage and what its latest red run found failing. */
function redMain(db: DatabaseSync, projectId: string, stage: ProjectStage): RedMain {
  const batch = db.prepare("SELECT failures FROM batches WHERE project_id=? AND result='red' ORDER BY ended_at DESC, started_at DESC, rowid DESC LIMIT 1")
    .get(projectId) as { failures: string } | undefined;
  let failures: unknown;
  try { failures = JSON.parse(batch?.failures ?? '[]'); } catch { /* damaged: no command is known to fail, so the attempt counts */ }
  const failing = Array.isArray(failures) ? failures.map((f: { cmd?: unknown } | null) => f?.cmd).filter((c): c is string => typeof c === 'string') : [];
  return { stage, failing };
}

/** Is the task held for the owner's OK: held, with its one open wait caused by `held_for_ok`? */
export function heldForOk(db: DatabaseSync, taskId: string): boolean {
  const open = db.prepare('SELECT cause_code FROM phases WHERE task_id=? AND ended_at IS NULL').all(taskId) as { cause_code: string | null }[];
  return open.length === 1 && open[0].cause_code === 'held_for_ok';
}

/** The waits for the AI plan under which started work stands still until a time, as an SQL list. */
export const PLAN_WAITS = "('waiting_limit','waiting_pace')";

/**
 * Has this loop of the project a task that was started and has not ended yet? A loop that is stopping waits for its own. A
 * sample project that stands still (standsStill) has none to wait for, whatever its tasks say: no computer works on them, so
 * they never end.
 */
export function hasStartedTask(db: DatabaseSync, projectId: string, loopId: string): boolean {
  const found = db.prepare(`SELECT 1 FROM tasks t WHERE t.project_id=? AND t.stage IN ('building','tests','review','merging') AND ${builtBySql('t')}=? LIMIT 1`)
    .get(projectId, loopId) !== undefined;
  return found && !standsStill(db, projectId);
}

/**
 * A loop of the project that is stopping becomes stopped once it has no started task left; the project's other loops do not
 * hold it. This is the engine's own move, so it leaves no Undo line. Returns true when it wrote 'stopped' for any loop. Call
 * inside the caller's transaction.
 */
export function settleStoppingLoop(db: DatabaseSync, projectId: string): boolean {
  const stopping = db.prepare(`SELECT id, state_reason_code FROM loops WHERE project_id=? AND job IN ${WORK_JOBS} AND state='stopping'`)
    .all(projectId) as { id: string; state_reason_code: string | null }[];
  let settled = false;
  for (const loop of stopping) {
    if (hasStartedTask(db, projectId, loop.id)) continue;
    settled = true;
    // A loop that stopped because its Finish-by date came keeps that reason: only the state moves.
    if (loop.state_reason_code === 'loop_finished') {
      db.prepare("UPDATE loops SET state='stopped' WHERE id=?").run(loop.id);
      continue;
    }
    const w = words('loop_stopped_owner');
    db.prepare("UPDATE loops SET state='stopped', state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template' WHERE id=?")
      .run(w.code, w.tech, w.plain, loop.id);
  }
  return settled;
}

export function getTask(db: DatabaseSync, id: string): TaskRow | undefined {
  return db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as TaskRow | undefined;
}

/** Makes `spec` the task's open phase, ending the one that was open. Does nothing when it already is that phase with that cause. */
export function setPhase(db: DatabaseSync, task: { id: string; project_id: string }, spec: PhaseSpec | null, now: number, attemptId: string | null = null, startedAt: number = now): boolean {
  const open = db.prepare('SELECT id, phase, cause_tech FROM phases WHERE task_id=? AND ended_at IS NULL').all(task.id) as { id: string; phase: string; cause_tech: string | null }[];
  const [code, tech, plain, by] = tp(spec?.cause);
  if (spec && open.length === 1 && open[0].phase === spec.phase && open[0].cause_tech === tech) return false;
  db.prepare('UPDATE phases SET ended_at=? WHERE task_id=? AND ended_at IS NULL').run(now, task.id);
  if (spec) {
    db.prepare('INSERT INTO phases (id, task_id, attempt_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), task.id, attemptId, task.project_id, spec.phase, code, tech, plain, by, startedAt);
  }
  return true;
}

/** A task that became ready has an open waiting phase from the moment it did (also when it was put there directly). */
export function ensureWaiting(db: DatabaseSync, task: TaskRow): void {
  const open = db.prepare('SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL').get(task.id);
  if (!open) setPhase(db, task, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, task.stage_since, null, task.stage_since);
}

/** Writes one line of a task's history, with its three texts. */
export function eventRow(db: DatabaseSync, o: { at: number; projectId: string; taskId: string; actorKind: 'runner' | 'system' | 'owner'; actorId: string | null; kind: string; text: Cause; data: object }): void {
  const w = cause(o.text);
  insertEvent(db, { at: o.at, projectId: o.projectId, taskId: o.taskId, actorKind: o.actorKind, actorId: o.actorId, kind: o.kind, text: w, plainBy: 'template', data: o.data });
}

/** Writes a question to the owner about a task, with its body in all three texts. Returns its id. */
export function writeQuestion(db: DatabaseSync, o: { projectId: string; taskId: string; question: QuestionSpec; now: number }): string {
  const id = randomUUID();
  const q = o.question; const [bc, bt, bp, bb] = tp(q.body);
  db.prepare('INSERT INTO questions (id, project_id, task_id, kind, blocks_text, body_code, body_tech, body_plain, body_plain_by, choices, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, o.projectId, o.taskId, q.kind, q.blocksText, bc, bt, bp, bb, JSON.stringify(q.choices), o.now);
  return id;
}

/**
 * Something happened to a task: run the state machine and write the outcome. Call inside a transaction (the caller
 * owns it, so that finishing a job and applying its meaning commit together). Returns what changed, or null when the
 * event does not fit where the task is now (a late report for an attempt that already ended is ignored).
 */
export function applyEvent(ctx: EngineContext, ob: Outbox, taskId: string, event: FlowEvent, attemptId: string | null = null): Transition | null {
  const { db } = ctx;
  const now = ctx.now();
  const before = getTask(db, taskId);
  if (!before) return null;
  const project = db.prepare('SELECT id, key, stage, machine_id, red_since, created_at FROM projects WHERE id=?').get(before.project_id) as { id: string; key: string; stage: ProjectStage; machine_id: string | null; red_since: number | null; created_at: number };
  // The try limit of the loop that built, or is building, the task's newest attempt: the one the event is about. A claim
  // needs no limit; its new attempt gets its loop only afterwards (server/engine/claim.ts).
  const loop = db.prepare(`SELECT l.max_attempts, l.state FROM tasks t JOIN loops l ON l.id=${builtBySql('t')} WHERE t.id=?`).get(taskId) as { max_attempts: number; state: string } | undefined;
  let attempt: AttemptRow | null = null;
  if (event.type === 'owner_start') {
    // The owner's Start looks up no attempt: a held task has none open, and the fresh one is made by the next claim.
    attempt = null;
  } else if (event.type === 'owner_stop') {
    // The owner's Stop fits a task with no attempt (ready) as well as one with an open attempt.
    attempt = db.prepare('SELECT id, n, machine_id, ended_at, files_changed, review_verdict FROM attempts WHERE task_id=? AND ended_at IS NULL ORDER BY n DESC LIMIT 1').get(taskId) as AttemptRow | undefined ?? null;
  } else if (event.type !== 'claim') {
    attempt = (attemptId
      ? db.prepare('SELECT id, n, machine_id, ended_at, files_changed, review_verdict FROM attempts WHERE id=?').get(attemptId)
      : db.prepare('SELECT id, n, machine_id, ended_at, files_changed, review_verdict FROM attempts WHERE task_id=? AND ended_at IS NULL ORDER BY n DESC LIMIT 1').get(taskId)) as AttemptRow | undefined ?? null;
    if (!attempt || attempt.ended_at !== null) return null;
  }
  // From the build on, a change is judged by the files it changes: in a sensitive area it is held to the next stage's
  // rules. The build's own report has the files first; after that they are the ones stored for the attempt.
  const assessed = attempt
    ? assessAttempt(db, taskId, event.type === 'build_done' ? event.result.files_changed : storedList(attempt.files_changed))
    : null;
  let stage: ProjectStage = assessed?.effective ?? project.stage;
  // After the merge the stage only decides whether the text says "reviewed", so it follows what happened, also when the
  // project's stage or areas were changed on the way.
  if (event.type === 'merge_done') stage = !attempt?.review_verdict ? 'prototype' : stage === 'prototype' ? 'development' : stage;
  // Where the merge would start, the project's approvals say whether the owner's OK comes first: by the risk of the task and
  // the sensitive areas the files really changed touch (the assessment the review is given, not the planned files).
  const needsOk = assessed && (event.type === 'review_done' || event.type === 'checks_done')
    ? needsApproval(readApprovals((db.prepare('SELECT approvals FROM projects WHERE id=?').get(project.id) as { approvals: string }).approvals),
      { risk: (before.risk as Risk | null) ?? 'medium', sensitive: assessed.hits.length > 0 }) ?? undefined
    : undefined;
  // A task that a Critical or repair task waits for is not held for a red main line (red-line.ts), so its failed checks count:
  // sent back uncounted, it would start again at once, for ever.
  const red = event.type === 'checks_done' && project.red_since !== null && !neededWhileRed(db, project.id).has(taskId)
    ? redMain(db, project.id, project.stage) : undefined;
  // Tests, a review or a merge that did not finish are run again: how often that has happened, and until when the next rests.
  // The wait names the cause this run reported, so that it reads as the one stepRetryHold works out from the stored result.
  const cause = event.type === 'checks_done' || event.type === 'merge_done' ? event.result.cause : undefined;
  const keeping = attempt !== null && isKeptStage(before.stage) ? { failed: stepRunsFailed(db, attempt.id), wait: keptHold(now, KEPT_STEPS[before.stage].step, cause).phase } : undefined;
  // A rule that names a second person has the change checked, also where the stage asks for no review.
  const secondReview = event.type === 'checks_done' && attempt !== null && secondPerson(db, attempt.id) !== undefined;
  const t = next(
    { id: before.id, stage: before.stage, priority: before.priority, kind: before.kind, attemptsCount: before.attempts_count, solo: before.solo === 1, envFailedInRow: attempt ? envFailedInRow(db, taskId) : 0,
      ...(event.type === 'owner_approve' ? { heldForOk: heldForOk(db, taskId) } : {}), ...(keeping ? { stepFailedRuns: keeping.failed } : {}) },
    attempt ? { id: attempt.id, n: attempt.n } : null, event, { projectStage: stage, maxAttempts: loop?.max_attempts ?? 3, canSplit: canSplit(db, before), ...(needsOk ? { needsOk } : {}), ...(red ? { redMain: red } : {}), ...(keeping ? { retryWait: keeping.wait } : {}), ...(secondReview ? { secondReview } : {}) },
  );
  if (!t) return null;

  const machineId = event.type === 'claim' ? event.machineId : attempt?.machine_id ?? null;
  const attemptRef = t.attemptCreate?.id ?? attempt?.id ?? null;

  if (t.attemptCreate) {
    const a = t.attemptCreate;
    db.prepare('INSERT INTO attempts (id, task_id, n, machine_id, person_id, tier, branch, started_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(a.id, taskId, a.n, a.machineId, a.personId, a.tier, a.branch, now);
  }
  if (t.attemptSet && attemptRef) {
    const s = t.attemptSet;
    db.prepare('UPDATE attempts SET head_sha=COALESCE(?,head_sha), base_sha=COALESCE(?,base_sha), files_changed=COALESCE(?,files_changed), review_verdict=COALESCE(?,review_verdict) WHERE id=?')
      .run(s.headSha ?? null, s.baseSha ?? null, s.filesChanged ? JSON.stringify(s.filesChanged) : null, s.reviewVerdict ? JSON.stringify(s.reviewVerdict) : null, attemptRef);
  }
  if (t.attemptEnd && attemptRef) {
    const [code, tech, plain, by] = tp(t.attemptEnd.fail);
    db.prepare('UPDATE attempts SET ended_at=?, outcome=?, counted=?, fail_code=?, fail_tech=?, fail_plain=?, fail_plain_by=? WHERE id=?')
      .run(now, t.attemptEnd.outcome, t.attemptEnd.counted ? 1 : 0, code, tech, plain, by, attemptRef);
  }

  const running = t.stage === 'building' || t.stage === 'tests' || t.stage === 'review' || t.stage === 'merging';
  setPhase(db, before, t.phase, now, running ? attemptRef : null);

  // Why the next step is as careful as it is, kept whenever a job is queued for the built change.
  const riskReasons = assessed && t.jobs.length ? JSON.stringify([{ code: assessed.reason.code, tech: assessed.reason.tech, plain: assessed.reason.plain }]) : null;
  const [rc, rt, rp, rb] = t.task.assignReason ? tp(t.task.assignReason) : [null, null, null, null];
  db.prepare(`UPDATE tasks SET stage=?, stage_since=CASE WHEN stage=? THEN stage_since ELSE ? END, updated_at=?, attempts_count=COALESCE(?, attempts_count), solo=COALESCE(?, solo),
      risk_reasons=COALESCE(?, risk_reasons), assignee_person_id=COALESCE(?, assignee_person_id),
      merged_at=COALESCE(?, merged_at), merged_sha=COALESCE(?, merged_sha),
      assign_reason_code=COALESCE(?, assign_reason_code), assign_reason_tech=COALESCE(?, assign_reason_tech), assign_reason_plain=COALESCE(?, assign_reason_plain), assign_reason_plain_by=COALESCE(?, assign_reason_plain_by)
    WHERE id=?`)
    .run(t.stage, t.stage, now, now, t.task.attemptsCount ?? null, t.task.solo === undefined ? null : t.task.solo ? 1 : 0, riskReasons, t.task.assigneePersonId ?? null,
      t.task.mergedSha ? now : null, t.task.mergedSha ?? null, rc, rt, rp, rb, taskId);

  // What became of the kept work is said only of an attempt an engineer worked on: when the computer failed before one ran,
  // nobody went on and nobody started again, and the next attempt that does start says it.
  const nobodyWorked = event.type === 'build_done' && attempt !== null && event.result.outcome === 'env_failed' && !engineerRan(db, attempt.id);
  // Said only when the runner really did go on from kept work, and before what came of the run.
  const wentOn = event.type === 'build_done' && !!event.result.resumed && !nobodyWorked;
  if (wentOn && attempt) {
    eventRow(db, { at: now, projectId: before.project_id, taskId, actorKind: 'system', actorId: null, kind: 'assigned', text: { code: 'work_resumed', params: { n: attempt.n } }, data: { attempt: attempt.n } });
  }
  // The other way round: the server asked for that work and the run started without it. Only when this attempt's job did ask.
  const reported = event.type === 'build_done' && attempt && !nobodyWorked && !event.result.resumed && event.result.clean_start
    && db.prepare("SELECT 1 FROM jobs WHERE attempt_id=? AND kind='build' AND json_extract(payload, '$.resume')").get(attempt.id)
    ? event.result.clean_start : undefined;
  const cleanStart = reported === 'nothing_kept' && attempt ? foundBefore(db, taskId, attempt.n) ?? reported : reported;
  if (cleanStart && attempt) {
    eventRow(db, { at: now, projectId: before.project_id, taskId, actorKind: 'system', actorId: null, kind: 'assigned', text: { code: 'work_not_used', params: { n: attempt.n, cause: cleanStart } }, data: { attempt: attempt.n } });
  }
  // No team works on a sample project that stands still, so the line about the owner's Start promises no turn there. The
  // ready-made histories of the sample data (sample-board.ts) are replayed through here with times from before their project
  // was made, which a real press never has: their lines stay as they are.
  const startedStill = event.type === 'owner_start' && now >= project.created_at && standsStill(db, before.project_id);
  for (const e of t.events) {
    const byOwner = event.type === 'owner_stop' || event.type === 'owner_start' || event.type === 'owner_approve';
    eventRow(db, { at: now, projectId: before.project_id, taskId, actorKind: byOwner ? 'owner' : event.type === 'lease_lost' ? 'system' : 'runner', actorId: byOwner || event.type === 'lease_lost' ? null : machineId, kind: e.kind, text: startedStill ? { code: 'task_started_sample', params: {} } : e.text, data: e.data });
  }
  if (t.question) writeQuestion(db, { projectId: before.project_id, taskId, question: t.question, now });
  let hintRead = false;
  for (const j of t.jobs) {
    if (!attemptRef) continue;
    createJob(db, {
      kind: j.kind, projectId: before.project_id, taskId, attemptId: attemptRef, machineId, priority: jobPriority(before),
      payload: buildPayload(db, j.kind, taskId, attemptRef),
    }, now);
    if (j.kind === 'build' || j.kind === 'review') countLessonsUsed(db, before.project_id);
    // The build is sent the owner's hint in its payload (server/engine/payload.ts): the task's story says so, once for each attempt.
    if (j.kind === 'build' && typeof before.hint === 'string' && before.hint.trim() !== '') {
      const n = t.attemptCreate?.n ?? attempt?.n;
      eventRow(db, { at: now, projectId: before.project_id, taskId, actorKind: 'system', actorId: null, kind: 'hint_read', text: { code: 'hint_read', params: { n } }, data: { attempt: n } });
      hintRead = true;
    }
  }
  // The task that just built sees its place in line, and after a test run starts the ones behind it move up.
  if (machineId && (event.type === 'checks_started' || t.jobs.some((j) => j.kind === 'checks') && attemptRef)) refreshTestWaits(db, machineId, now);

  const after = getTask(db, taskId)!;
  // The owner's Stop and Start write their own Undo lines (server/routes/task-stop.ts, task-start.ts); the owner's OK has none
  // (the owner can still press Stop until the merge is being pushed).
  if (event.type !== 'owner_stop' && event.type !== 'owner_start' && event.type !== 'owner_approve') record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: taskId, before: before as Record<string, unknown>, after: after as Record<string, unknown> });
  // A review that passed hands its follow-up findings to the product manager, in the same transaction; also when the change
  // waits for the owner's OK before it merges.
  if (event.type === 'review_done' && (t.stage === 'merging' || t.stage === 'held') && event.result.verdict) createFollowUpTasks(db, before, event.result.verdict, now);
  ob.add('tasks', project.key);
  if (t.events.length || hintRead || cleanStart || wentOn) ob.add('events', project.key);
  if (t.question) ob.add('questions', project.key);
  if (!running && settleStoppingLoop(db, project.id)) ob.add('loops');
  // A stopping loop says that its change now waits for the limit (server/routes/loops.ts), so open Loops screens are told.
  if (loop?.state === 'stopping' && t.stage === 'review' && t.phase?.cause?.code === 'waiting_limit') ob.add('loops');
  return t;
}

/** Runs `work` in one transaction and tells the screens afterwards. */
export function inTransaction<T>(ctx: EngineContext, work: (ob: Outbox) => T): T {
  const ob = new Outbox();
  const result = transaction(ctx.db, () => work(ob));
  ob.flush(ctx.publish);
  return result;
}
