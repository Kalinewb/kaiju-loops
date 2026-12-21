// Hands the whole-suite run of a project's main line to a machine, and records what it found. The decisions are in
// batch.ts (when a run is due, what red and green do); this file is the job that carries a run to a machine and back.
import type { BatchPayload, CheckSpec, ProjectInfo } from '../../shared/runner-api.ts';
import type { BatchResult } from '../../shared/runner-api.ts';
import { applyBatchResult, isBatchDue, startBatch } from './batch.ts';
import type { BatchOutcome } from './batch.ts';
import type { EngineContext, Outbox } from './context.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { DEFAULT_CHECK_TIMEOUT_S } from './payload.ts';

/** The `full` list of a project's check_config: `{cmd, expect}` or plain text (which expects exit 0). Anything else is left out. */
export function fullChecks(checkConfig: string): { checks: CheckSpec[]; timeout_s: number } {
  let config: { full?: unknown; timeout_s?: unknown } = {};
  try { const parsed = JSON.parse(checkConfig) as unknown; if (parsed && typeof parsed === 'object') config = parsed as typeof config; } catch { /* no usable config: no full run */ }
  const checks: CheckSpec[] = [];
  for (const item of Array.isArray(config.full) ? config.full as unknown[] : []) {
    if (typeof item === 'string' && item.trim()) checks.push({ cmd: item, expect: 'exit0' });
    else if (item && typeof item === 'object' && typeof (item as CheckSpec).cmd === 'string' && (item as CheckSpec).cmd.trim()) {
      const { cmd, expect } = item as { cmd: string; expect?: unknown };
      checks.push({ cmd, expect: typeof expect === 'string' && expect ? expect : 'exit0' });
    }
  }
  const timeout = typeof config.timeout_s === 'number' && config.timeout_s > 0 ? config.timeout_s : DEFAULT_CHECK_TIMEOUT_S;
  return { checks, timeout_s: timeout };
}

/**
 * A run whose job is gone (the lease ran out: the machine stopped or crashed) has no one to report it. It is closed with
 * no result, so that the run is due again instead of waiting for ever.
 */
export function endLostBatches(ctx: EngineContext): void {
  const open = ctx.db.prepare(`SELECT b.id FROM batches b WHERE b.ended_at IS NULL AND NOT EXISTS
    (SELECT 1 FROM jobs j WHERE j.kind='batch' AND j.state IN ('queued','leased') AND json_extract(j.payload, '$.batch_id') = b.id)`).all() as { id: string }[];
  for (const { id } of open) applyBatchResult(ctx.db, id, { result: 'not_run' }, ctx.now());
}

/**
 * For each project on this machine whose loop is running and whose whole suite is due: starts the run on the latest merged
 * commit, makes its batch job for this machine, leases it and returns it. A project with no `full` commands or no merged
 * task starts nothing and writes nothing.
 */
export function takeBatch(ctx: EngineContext, _ob: Outbox, machine: { id: string }): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const projects = db.prepare(`SELECT p.id, p.key, p.name, p.repo_url, p.main_branch, p.check_config FROM projects p JOIN loops l ON l.project_id = p.id
    WHERE l.state='running' AND p.machine_id=? ORDER BY p.key`).all(machine.id) as unknown as (ProjectInfo & { check_config: string })[];
  for (const p of projects) {
    const { checks, timeout_s } = fullChecks(p.check_config);
    if (!checks.length || !isBatchDue(db, p.id, now)) continue;
    const latest = db.prepare("SELECT merged_sha FROM tasks WHERE project_id=? AND stage='merged' AND merged_at IS NOT NULL AND merged_sha IS NOT NULL ORDER BY merged_at DESC, seq DESC LIMIT 1")
      .get(p.id) as { merged_sha: string } | undefined;
    if (!latest) continue;
    const batchId = startBatch(db, p.id, latest.merged_sha, now);
    if (!batchId) continue;
    const payload: BatchPayload = {
      kind: 'batch', batch_id: batchId, project: { id: p.id, key: p.key, name: p.name, repo_url: p.repo_url, main_branch: p.main_branch },
      sha: latest.merged_sha, checks, timeout_s,
    };
    const id = createJob(db, { kind: 'batch', projectId: p.id, machineId: machine.id, payload }, now);
    leaseJob(db, id, now, ctx.leaseMs);
    return getJob(db, id)!;
  }
  return null;
}

/**
 * A batch job ended: the runner's result, or an error (the runner failed, so the run is not counted and is due again).
 * Tells the screens about what a red or green result changed.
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
  const applied = applyBatchResult(ctx.db, batchId, outcome, ctx.now());
  if (applied.outcome === 'red' || applied.outcome === 'green' && applied.turnedGreen) {
    const { key } = ctx.db.prepare('SELECT key FROM projects WHERE id=?').get(job.project_id) as { key: string };
    ob.add('tasks', key);
    ob.add('events', key);
  }
}
