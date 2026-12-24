// Hands the whole-suite run of a project's main line to a machine, and records what it found. The decisions are in
// batch.ts (when a run is due, what red and green do); this file is the job that carries a run to a machine and back.
import type { BatchPayload, ProjectInfo } from '../../shared/runner-api.ts';
import type { BatchResult } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import { LOST_RUNS_IN_ROW, applyBatchResult, isBatchDue, lostRunsInRow, newestEndedRun, pendingRevert, startBatch, suiteStandingStill } from './batch.ts';
import type { BatchOutcome } from './batch.ts';
import type { EngineContext, Outbox } from './context.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { readCheckConfig, withInstall } from './payload.ts';
import { hasWorkLoop } from './project-loops.ts';
import { systemEvent } from './system-event.ts';

/**
 * A run whose job is gone (the lease ran out: the machine stopped or crashed) has no one to report it. It is closed with
 * no result, so that the run is due again instead of waiting for ever: at once, or after a rest when runs keep being
 * lost (see isBatchDue). The run that fills such a row is written in the project's history, so once for each row.
 */
export function endLostBatches(ctx: EngineContext, ob: Outbox): void {
  const open = ctx.db.prepare(`SELECT b.id, b.sha, p.id AS projectId, p.key, p.name FROM batches b JOIN projects p ON p.id = b.project_id
    WHERE b.ended_at IS NULL AND NOT EXISTS
    (SELECT 1 FROM jobs j WHERE j.kind='batch' AND j.state IN ('queued','leased') AND json_extract(j.payload, '$.batch_id') = b.id)`)
    .all() as { id: string; sha: string; projectId: string; key: string; name: string }[];
  for (const { id, sha, projectId, key, name } of open) {
    applyBatchResult(ctx.db, id, { result: 'not_run' }, ctx.now());
    if (lostRunsInRow(ctx.db, projectId) !== LOST_RUNS_IN_ROW) continue;
    // The same kind as a run that could not run.
    systemEvent(ctx.db, { at: ctx.now(), projectId, taskId: null, kind: 'red', text: words('batch_lost_often', { project: name }), data: { batch_id: id, sha } });
    ob.add('events', key);
  }
}

/**
 * For each project on this machine with a running loop whose whole suite is due: starts the run on the latest merged
 * commit (or the revert commit while a red main line waits for one), makes its batch job for this machine, leases it and returns it. A project with no `full` commands or no merged
 * task starts nothing and writes nothing.
 */
export function takeBatch(ctx: EngineContext, _ob: Outbox, machine: { id: string }): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const projects = db.prepare(`SELECT p.id, p.key, p.name, p.repo_url, p.main_branch, p.check_config FROM projects p
    WHERE p.machine_id=? AND ${hasWorkLoop('p.id')} ORDER BY p.key`).all(machine.id) as unknown as (ProjectInfo & { check_config: string })[];
  for (const p of projects) {
    const { full: checks, timeout_s } = readCheckConfig(p.check_config);
    if (!checks.length || !isBatchDue(db, p.id, now)) continue;
    const latest = db.prepare("SELECT merged_sha, merged_at FROM tasks WHERE project_id=? AND stage='merged' AND merged_at IS NOT NULL AND merged_sha IS NOT NULL ORDER BY merged_at DESC, seq DESC LIMIT 1")
      .get(p.id) as { merged_sha: string; merged_at: number } | undefined;
    // After a revert the commit that holds it is tested, unless a task merged after that red run ended.
    const revert = pendingRevert(db, p.id);
    const sha = revert && !(latest && latest.merged_at > revert.endedAt) ? revert.sha : latest?.merged_sha;
    if (!sha) continue;
    const batchId = startBatch(db, p.id, sha, now);
    if (!batchId) continue;
    const payload: BatchPayload = {
      kind: 'batch', batch_id: batchId, project: { id: p.id, key: p.key, name: p.name, repo_url: p.repo_url, main_branch: p.main_branch },
      sha, checks, timeout_s, ...withInstall(p.check_config),
    };
    const id = createJob(db, { kind: 'batch', projectId: p.id, machineId: machine.id, payload }, now);
    leaseJob(db, id, now, ctx.leaseMs);
    return getJob(db, id)!;
  }
  return null;
}

/**
 * A batch job ended: the runner's result, or an error (the runner failed, so the run is not counted and is due again
 * after a rest). Tells the screens about what a red or green result changed, and that a stand-still of the run is over.
 * A run that could not run is written in the project's history, once for each row of such runs.
 */
export function finishBatch(ctx: EngineContext, ob: Outbox, job: JobRow, done: { error: string } | { result: BatchResult }): void {
  const batchId = (JSON.parse(job.payload) as { batch_id?: string }).batch_id;
  if (!batchId) return;
  let outcome: BatchOutcome = { result: 'not_run' };
  if ('result' in done) {
    const r = done.result;
    if (r.outcome === 'green') outcome = { result: 'green' };
    else if (r.outcome === 'red') outcome = { result: 'red', failures: r.failures ?? [] };
  }
  // Asked before the result is recorded, which ends it.
  const stood = suiteStandingStill(ctx.db, job.project_id) !== null;
  const applied = applyBatchResult(ctx.db, batchId, outcome, ctx.now());
  const changed = applied.outcome === 'red' || applied.outcome === 'green' && applied.turnedGreen;
  // The run before this one, when it also could not run, has said it already.
  const notRun = applied.outcome === 'not_run' && !newestEndedRun(ctx.db, job.project_id, batchId)?.couldNotRun;
  // Now's line about it has to go, also when the main line was not red.
  const worksAgain = stood && (applied.outcome === 'green' || applied.outcome === 'red');
  if (!changed && !notRun && !worksAgain) return;
  const { key, name } = ctx.db.prepare('SELECT key, name FROM projects WHERE id=?').get(job.project_id) as { key: string; name: string };
  if (notRun) {
    const detail = ('error' in done ? done.error : done.result.detail)?.slice(0, 4000);
    const { sha } = ctx.db.prepare('SELECT sha FROM batches WHERE id=?').get(batchId) as { sha: string };
    // The same kind as a bisect that could not run (bisect-finish.ts).
    systemEvent(ctx.db, { at: ctx.now(), projectId: job.project_id, taskId: null, kind: 'red', text: words('batch_not_run', { project: name, detail }), data: { batch_id: batchId, sha } });
  }
  if (changed) ob.add('tasks', key);
  ob.add('events', key);
}
