// The batch run: the whole test suite on a project's main line (docs/ARCHITECTURE.md sections 3 and 5). This file
// decides when one is due, starts its row and records what it found. Ported from the server-side rules of the loop's
// nightly.sh (batch_due and the red file). Running the tests, holding other work and reverting are other code. The time
// is always passed in; nothing here reads a clock.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../../shared/api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import type { ProjectStage } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import { record } from '../changes.ts';
import { bisectStanding } from './bisect-job.ts';
import { transaction } from '../db.ts';
import { getTask, setPhase } from './apply.ts';
import { failedChecks } from './failed-checks.ts';
import { systemEvent } from './system-event.ts';
import { hasWorkLoop, projectLoopSql } from './project-loops.ts';

/** The loop's BATCH_MERGES and BATCH_AGE, for a project with no loop row (the table's own defaults). */
const DEFAULT_MERGES = 5;
const DEFAULT_AGE_S = 6 * 3600;
/** While the main line is red and nothing merges, it is tested again after this long, in case the cause was outside the code. */
export const RED_RETRY_MS = 6 * 3600_000;
/** After a run that could not run, or one too many lost in a row, the next one waits this long: whatever stopped it is likely still there. */
export const NOT_RUN_REST_MS = 30 * 60_000;
/** From this many lost runs in a row on, each one is followed by that rest: the suite itself may be bringing the computer down. */
export const LOST_RUNS_IN_ROW = 3;

/** One command that failed on the main line. */
export interface BatchFailure { cmd: string; expect?: string; exit: number | null }
export type BatchOutcome =
  | { result: 'green' }
  | { result: 'red'; failures: BatchFailure[] }
  /** The tests could not be run, which says nothing about the code. */
  | { result: 'not_run' };

export interface Applied {
  /** ignored: there is no such batch, or it had already ended. */
  outcome: 'green' | 'red' | 'not_run' | 'ignored';
  /** The repair task this result created. */
  repairTaskId?: string;
  /** True when this green result ended a red main line. */
  turnedGreen?: boolean;
}

export const BATCH_CODES = ['green_main', 'repair_task', 'red_repair_merged', 'red_repair_open'] as const satisfies readonly WordCode[];
export type BatchCode = (typeof BATCH_CODES)[number];

/** The words of a batch code: a thin wrapper, the texts live in shared/words.ts with every other recorded reason. */
export function batchWords(code: BatchCode, params: { project?: string; since?: string } = {}): Words & { code: BatchCode } {
  return { ...words(code, params), code };
}

interface ProjectRow { id: string; key: string; name: string; stage: ProjectStage; red_since: number | null }
interface BatchRow { id: string; project_id: string; sha: string; started_at: number; ended_at: number | null }

const projectRow = (db: DatabaseSync, id: string) =>
  db.prepare('SELECT id, key, name, stage, red_since FROM projects WHERE id=?').get(id) as ProjectRow | undefined;

const running = (db: DatabaseSync, projectId: string) =>
  db.prepare('SELECT 1 FROM batches WHERE project_id=? AND ended_at IS NULL').get(projectId) !== undefined;

/**
 * A red main line whose latest result names a revert commit: that commit, not the merged task's, holds the main line
 * now, and it waits to be tested. Only a later run with a result ends the wait. One without (it could not run, was lost
 * or has no job) says nothing about that commit, so it is tested again as soon as isBatchDue allows. Null when there is
 * no such wait.
 */
export function pendingRevert(db: DatabaseSync, projectId: string): { sha: string; endedAt: number } | null {
  const project = projectRow(db, projectId);
  if (!project || project.red_since === null) return null;
  const last = db.prepare('SELECT revert_sha, ended_at FROM batches WHERE project_id=? AND result IS NOT NULL ORDER BY ended_at DESC, started_at DESC LIMIT 1').get(projectId) as
    { revert_sha: string | null; ended_at: number } | undefined;
  if (!last?.revert_sha) return null;
  return { sha: last.revert_sha, endedAt: last.ended_at };
}

/**
 * The project's newest ended run other than `except`: when it ended, and whether it could not run. That is a run with no
 * result whose job came back, as done or failed: the machine was there and the tests could not be run. A run whose job
 * was lost (the machine stopped), or that has no job, is not one.
 */
export function newestEndedRun(db: DatabaseSync, projectId: string, except = ''): { endedAt: number; couldNotRun: boolean } | undefined {
  const run = db.prepare('SELECT id, ended_at, result FROM batches WHERE project_id=? AND ended_at IS NOT NULL AND id<>? ORDER BY ended_at DESC, started_at DESC, rowid DESC LIMIT 1')
    .get(projectId, except) as { id: string; ended_at: number; result: string | null } | undefined;
  if (!run) return undefined;
  const couldNotRun = run.result === null && db.prepare("SELECT 1 FROM jobs WHERE kind='batch' AND project_id=? AND state IN ('done','failed') AND json_extract(payload, '$.batch_id') = ?")
    .get(projectId, run.id) !== undefined;
  return { endedAt: run.ended_at, couldNotRun };
}

/**
 * How many of the project's newest ended runs were lost one after another: no result, and a job in state 'lost' (the
 * machine stopped answering). Counts no further than one past LOST_RUNS_IN_ROW, enough to tell the run that filled the
 * row from the later ones.
 */
export function lostRunsInRow(db: DatabaseSync, projectId: string): number {
  const runs = db.prepare(`SELECT b.result IS NULL AND EXISTS (SELECT 1 FROM jobs j WHERE j.kind='batch' AND j.project_id=b.project_id AND j.state='lost'
      AND json_extract(j.payload, '$.batch_id') = b.id) AS lost
    FROM batches b WHERE b.project_id=? AND b.ended_at IS NOT NULL ORDER BY b.ended_at DESC, b.started_at DESC, b.rowid DESC LIMIT ?`)
    .all(projectId, LOST_RUNS_IN_ROW + 1) as { lost: number }[];
  const other = runs.findIndex((r) => !r.lost);
  return other < 0 ? runs.length : other;
}

/**
 * Does the project's full test run stand still, and since when? The ended runs after the last one with a result decide
 * (all of them when none has one). It does when one of them could not run (as in newestEndedRun), or when
 * LOST_RUNS_IN_ROW or more in a row among them were lost (as in lostRunsInRow). Only a run with a result ends that: a
 * later lost run, a run with no job or a run still going changes nothing. `since` is the end of the first of those runs.
 * `cause` says what is among them: runs that could not run ('not_run'), runs that were lost ('lost'), or 'both'.
 * Null when it does not stand still.
 */
export function suiteStandingStill(db: DatabaseSync, projectId: string): { since: number; cause: 'not_run' | 'lost' | 'both' } | null {
  const job = (states: string) => `EXISTS (SELECT 1 FROM jobs j WHERE j.kind='batch' AND j.project_id=b.project_id AND j.state IN (${states})
      AND json_extract(j.payload, '$.batch_id') = b.id)`;
  const runs = db.prepare(`SELECT b.ended_at, ${job("'done','failed'")} AS could_not_run, ${job("'lost'")} AS lost
    FROM batches b WHERE b.project_id=?1 AND b.ended_at IS NOT NULL AND b.result IS NULL
      AND NOT EXISTS (SELECT 1 FROM batches r WHERE r.project_id=?1 AND r.result IS NOT NULL AND (r.ended_at, r.started_at, r.rowid) > (b.ended_at, b.started_at, b.rowid))
    ORDER BY b.ended_at, b.started_at, b.rowid`).all(projectId) as { ended_at: number; could_not_run: number; lost: number }[];
  let lost = 0;
  const stands = runs.some((r) => {
    lost = r.lost ? lost + 1 : 0;
    return r.could_not_run || lost >= LOST_RUNS_IN_ROW;
  });
  if (!stands) return null;
  const anyLost = runs.some((r) => r.lost);
  const cause = !anyLost ? 'not_run' : runs.some((r) => r.could_not_run) ? 'both' : 'lost';
  return { since: runs[0]!.ended_at, cause };
}

/**
 * Where the project's full test run stands: 'going' while one is open; 'resting' for NOT_RUN_REST_MS after a run that
 * could not run, or after the LOST_RUNS_IN_ROW-th or a later lost run in a row; null when neither. Only reads.
 */
export function suiteRunState(db: DatabaseSync, projectId: string, now: number): 'going' | 'resting' | null {
  if (running(db, projectId)) return 'going';
  const newest = newestEndedRun(db, projectId);
  const rests = newest !== undefined && now - newest.endedAt < NOT_RUN_REST_MS && (newest.couldNotRun || lostRunsInRow(db, projectId) >= LOST_RUNS_IN_ROW);
  return rests ? 'resting' : null;
}

/**
 * Is it time to run the whole suite on this project's main line? Never while a run is going, nor during the rest (see
 * suiteRunState), whatever merged since and even while the main line is red. Fewer lost runs do not rest.
 */
export function isBatchDue(db: DatabaseSync, projectId: string, now: number): boolean {
  const project = projectRow(db, projectId);
  if (!project || suiteRunState(db, projectId, now) !== null) return false;
  const red = project.red_since !== null;
  // A run that could not run or was lost has no result, so it does not count: the one before it still does.
  const last = db.prepare('SELECT sha, started_at, ended_at FROM batches WHERE project_id=? AND result IS NOT NULL ORDER BY ended_at DESC, started_at DESC LIMIT 1').get(projectId) as
    { sha: string; started_at: number; ended_at: number } | undefined;
  // A merge made while that run was going is not in the commit it tested, so it counts from the run's start.
  const { n } = db.prepare('SELECT count(*) AS n FROM tasks WHERE project_id=? AND merged_at >= ? AND merged_sha IS NOT ?')
    .get(projectId, last?.started_at ?? 0, last?.sha ?? '') as { n: number };
  // As in the loop: with no run on record there is nothing to wait for.
  if (!last) return red || n > 0;
  if (red) return n > 0 || pendingRevert(db, projectId) !== null || now - last.ended_at >= RED_RETRY_MS;
  const loop = db.prepare(`SELECT batch_merges, batch_age_s FROM loops WHERE id=${projectLoopSql('?1')}`).get(projectId) as { batch_merges: number; batch_age_s: number } | undefined;
  return n >= (loop?.batch_merges ?? DEFAULT_MERGES) || (n > 0 && now - last.ended_at >= (loop?.batch_age_s ?? DEFAULT_AGE_S) * 1000);
}

/** Writes the row of a run on `sha` and returns its id, or null when the project has a run going or is not there. */
export function startBatch(db: DatabaseSync, projectId: string, sha: string, now: number): string | null {
  return transaction(db, () => {
    if (!projectRow(db, projectId) || running(db, projectId)) return null;
    const green = db.prepare("SELECT sha FROM batches WHERE project_id=? AND result='green' ORDER BY ended_at DESC, started_at DESC LIMIT 1").get(projectId) as { sha: string } | undefined;
    const id = randomUUID();
    db.prepare('INSERT INTO batches (id, project_id, sha, from_sha, started_at) VALUES (?,?,?,?,?)').run(id, projectId, sha, green?.sha ?? null, now);
    return id;
  });
}

/**
 * The red line of a project as things stand now, or null when it is not red or has no red run on record. The failing
 * commands come from its newest red run. In development it also says where the repair is: being built while one is
 * open; merged when one merged that the run did not test; otherwise there is none. What applyBatchResult stores is
 * this, at the moment of the run; a repair that merges or is dropped later changes what it says. It also says when no loop
 * that takes tasks is running; in development an open repair that nobody is building then waits.
 */
export function redMainWords(db: DatabaseSync, projectId: string): (Words & { code: string }) | null {
  const project = projectRow(db, projectId);
  if (!project || project.red_since === null) return null;
  const run = db.prepare("SELECT sha, started_at, failures FROM batches WHERE project_id=? AND result='red' ORDER BY ended_at DESC, started_at DESC LIMIT 1").get(projectId) as
    { sha: string; started_at: number; failures: string } | undefined;
  if (!run) return null;
  const failures = JSON.parse(run.failures) as BatchFailure[];
  const idle = !workLoopIn(db, projectId, "'running'");
  const repair = project.stage !== 'development' ? undefined
    : openRepair(db, projectId) ? (idle && !repairBeingBuilt(db, projectId) ? 'waits' : undefined)
    : mergedRepair(db, projectId, run) ? 'merged' : 'none';
  const search = project.stage === 'maintained' ? bisectStanding(db, projectId) : undefined;
  return words(`red_main_${project.stage}`, { project: project.name, since: timeOfDay(project.red_since), failing: failures.length, checks: failures.map((f) => f.cmd).join('; '), repair, search, idle });
}

const openRepair = (db: DatabaseSync, projectId: string) =>
  db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND kind='repair' AND stage NOT IN ('merged','dropped')").get(projectId) !== undefined;

const workLoopIn = (db: DatabaseSync, projectId: string, states: string) =>
  db.prepare(`SELECT 1 FROM projects p WHERE p.id=? AND ${hasWorkLoop('p.id', states)}`).get(projectId) !== undefined;

/** A job of an open repair is leased, or the repair has started and a loop that is stopping still finishes it. */
const repairBeingBuilt = (db: DatabaseSync, projectId: string) =>
  db.prepare(`SELECT 1 FROM tasks t WHERE t.project_id=? AND t.kind='repair' AND t.stage NOT IN ('merged','dropped')
    AND (EXISTS (SELECT 1 FROM jobs j WHERE j.task_id=t.id AND j.state='leased') OR (t.stage<>'ready' AND ${hasWorkLoop('t.project_id', "'stopping'")}))`)
    .get(projectId) !== undefined;

/** A repair merged while this run was going, or after it: it is not in the commit the run tested. */
const mergedRepair = (db: DatabaseSync, projectId: string, run: { sha: string; started_at: number }) =>
  db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND kind='repair' AND stage='merged' AND merged_at >= ? AND merged_sha IS NOT ?")
    .get(projectId, run.started_at, run.sha) !== undefined;

/**
 * The one repair task for a red main line, unless one is still open or one merged during the run. Its checks are what
 * failed, so it is ready. When it makes none it says why.
 */
function createRepair(db: DatabaseSync, project: ProjectRow, batch: BatchRow, failures: BatchFailure[], now: number): { id: string } | { skipped: 'open' | 'merged_during_run' } {
  if (openRepair(db, project.id)) return { skipped: 'open' };
  // A repair merged while this run was going is not in the commit it tested: its red may already be fixed, and the
  // next run, which includes the repair, decides. One defect, one task.
  if (mergedRepair(db, project.id, batch)) return { skipped: 'merged_during_run' };
  const batchId = batch.id;
  const checks = failedChecks(failures);
  const { seq } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM tasks WHERE project_id=?').get(project.id) as { seq: number };
  const id = `${project.key}-${seq}`;
  const why = words('priority_repair');
  db.prepare(`INSERT INTO tasks (id, project_id, seq, title, body, kind, source, source_ref, stage, stage_since, priority,
      priority_reason_code, priority_reason_tech, priority_reason_plain, priority_reason_plain_by, checks, created_at, updated_at)
    VALUES (?,?,?,'Repair the main line',?,'repair','batch',?,'ready',?,'critical',?,?,?,'template',?,?,?)`)
    .run(id, project.id, seq, batchWords('repair_task').plain, batchId, now, why.code, why.tech, why.plain, JSON.stringify(checks), now, now);
  const task = getTask(db, id)!;
  setPhase(db, task, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, now);
  record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: id, before: null, after: task });
  return { id };
}

/**
 * Records what a run found, in one transaction. A run that could not run is closed without a result, so that it is due
 * again (after a rest, see isBatchDue); the project stays as it was. A second result for the same run changes nothing.
 */
export function applyBatchResult(db: DatabaseSync, batchId: string, outcome: BatchOutcome, now: number): Applied {
  // A red result must name what failed: the repair task's checks are those commands.
  if (outcome.result === 'red' && !outcome.failures.length) throw new Error('a red batch result must name at least one failing command');
  return transaction(db, (): Applied => {
    const batch = db.prepare('SELECT id, project_id, sha, started_at, ended_at FROM batches WHERE id=?').get(batchId) as BatchRow | undefined;
    if (!batch || batch.ended_at !== null) return { outcome: 'ignored' };
    if (outcome.result === 'not_run') {
      db.prepare('UPDATE batches SET ended_at=? WHERE id=?').run(now, batchId);
      return { outcome: 'not_run' };
    }
    const failures = outcome.result === 'red' ? outcome.failures : [];
    db.prepare('UPDATE batches SET ended_at=?, result=?, failures=? WHERE id=?').run(now, outcome.result, JSON.stringify(failures), batchId);
    const project = projectRow(db, batch.project_id)!;
    const data = { batch_id: batchId, sha: batch.sha };

    if (outcome.result === 'green') {
      if (project.red_since === null) return { outcome: 'green' };
      db.prepare('UPDATE projects SET red_since=NULL, red_code=NULL, red_tech=NULL, red_plain=NULL, red_plain_by=NULL WHERE id=?').run(project.id);
      // A task held for the red line no longer has that cause: it waits to start, as at any other time.
      const held = db.prepare(`SELECT DISTINCT t.id, t.project_id FROM tasks t JOIN phases ph ON ph.task_id = t.id
        WHERE t.project_id=? AND ph.phase='waiting_red' AND ph.ended_at IS NULL`).all(project.id) as { id: string; project_id: string }[];
      for (const t of held) {
        setPhase(db, t, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, now);
        // Kind 'green', not 'moved': task-undo reads a task's latest 'moved' event.
        systemEvent(db, { at: now, projectId: project.id, taskId: t.id, kind: 'green', text: words('red_wait_ended', { project: project.name }), data });
      }
      systemEvent(db, { at: now, projectId: project.id, taskId: null, kind: 'green', text: batchWords('green_main', { project: project.name, since: timeOfDay(project.red_since) }), data });
      return { outcome: 'green', turnedGreen: true };
    }

    const since = project.red_since ?? now;
    // The repair comes first: the project's sentence says whether one is being built.
    const repair = project.stage === 'development' ? createRepair(db, project, batch, failures, now) : undefined;
    const repairTaskId = repair && 'id' in repair ? repair.id : undefined;
    const skipped = repair && 'skipped' in repair ? repair.skipped : undefined;
    db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(since, project.id);
    // Never null: the project is red and this run is on record.
    const text = redMainWords(db, project.id)!;
    db.prepare("UPDATE projects SET red_code=?, red_tech=?, red_plain=?, red_plain_by='template' WHERE id=?")
      .run(text.code, text.tech, text.plain, project.id);
    const eventText = skipped === 'merged_during_run' ? batchWords('red_repair_merged') : skipped === 'open' ? batchWords('red_repair_open') : text;
    systemEvent(db, { at: now, projectId: project.id, taskId: repairTaskId ?? null, kind: 'red', text: eventText, data: { ...data, failing: failures.length } });
    return { outcome: 'red', ...(repairTaskId ? { repairTaskId } : {}) };
  });
}
