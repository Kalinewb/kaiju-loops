// Jobs: what a runner is asked to do. A job is created queued, leased to one machine for a while, and finished once.
// Pure table work: what a finished job means for its task is decided by apply.ts.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../db.ts';
import type { JobKind } from '../../shared/runner-api.ts';

export interface JobRow {
  id: string; kind: JobKind | 'batch' | 'deploy' | 'role' | 'plain'; task_id: string | null; attempt_id: string | null; project_id: string;
  machine_id: string | null; priority: number; payload: string; state: 'queued' | 'leased' | 'done' | 'failed' | 'lost';
  lease_until: number | null; created_at: number; started_at: number | null; ended_at: number | null; result: string | null;
}

export interface JobSpec { kind: JobRow['kind']; projectId: string; taskId?: string; attemptId?: string; machineId: string | null; priority?: number; payload?: object }

export function createJob(db: DatabaseSync, spec: JobSpec, now: number): string {
  const id = randomUUID();
  db.prepare('INSERT INTO jobs (id, kind, task_id, attempt_id, project_id, machine_id, priority, payload, state, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, spec.kind, spec.taskId ?? null, spec.attemptId ?? null, spec.projectId, spec.machineId, spec.priority ?? 0, JSON.stringify(spec.payload ?? {}), 'queued', now);
  return id;
}

export function getJob(db: DatabaseSync, id: string): JobRow | undefined {
  return db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as JobRow | undefined;
}

/** Leases a queued job to a machine: the one with the highest priority, then the oldest. `canLease` skips jobs for other reasons. */
export function leaseNext(db: DatabaseSync, o: { machineId: string; kinds: JobRow['kind'][]; now: number; leaseMs: number }): JobRow | null {
  if (!o.kinds.length) return null;
  return transaction(db, () => {
    const marks = o.kinds.map(() => '?').join(',');
    const job = db.prepare(`SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND kind IN (${marks}) ORDER BY priority DESC, created_at ASC, id ASC LIMIT 1`).get(o.machineId, ...o.kinds) as JobRow | undefined;
    if (!job) return null;
    db.prepare("UPDATE jobs SET state='leased', lease_until=?, started_at=COALESCE(started_at, ?) WHERE id=? AND state='queued'").run(o.now + o.leaseMs, o.now, job.id);
    return { ...job, state: 'leased', lease_until: o.now + o.leaseMs, started_at: job.started_at ?? o.now };
  });
}

/** Leases one particular queued job (used when the job was just made for the machine that asked). */
export function leaseJob(db: DatabaseSync, id: string, now: number, leaseMs: number): void {
  db.prepare("UPDATE jobs SET state='leased', lease_until=?, started_at=COALESCE(started_at, ?) WHERE id=? AND state='queued'").run(now + leaseMs, now, id);
}

/** Pushes the lease of each job this machine holds to `now + leaseMs`. Returns the ids that were extended; the rest are not its to run. */
export function extendLeases(db: DatabaseSync, machineId: string, ids: string[], now: number, leaseMs: number): string[] {
  const put = db.prepare("UPDATE jobs SET lease_until=? WHERE id=? AND machine_id=? AND state='leased'");
  return ids.filter((id) => Number(put.run(now + leaseMs, id, machineId).changes) > 0);
}

/**
 * Ends a job once. Only a leased job of this machine can finish; a second finish, and a finish after the lease was
 * lost, change nothing and say so (`first: false`).
 */
export function finishJob(db: DatabaseSync, id: string, machineId: string, state: 'done' | 'failed', result: object | null, now: number): { first: boolean; job: JobRow | undefined } {
  const r = db.prepare("UPDATE jobs SET state=?, ended_at=?, lease_until=NULL, result=? WHERE id=? AND machine_id=? AND state='leased'")
    .run(state, now, result === null ? null : JSON.stringify(result), id, machineId);
  return { first: Number(r.changes) > 0, job: getJob(db, id) };
}

/** Marks every leased job whose lease ran out as lost, and returns them (with the state they were in). */
export function expireJobs(db: DatabaseSync, now: number): JobRow[] {
  const late = db.prepare("SELECT * FROM jobs WHERE state='leased' AND lease_until < ? ORDER BY lease_until, id").all(now) as unknown as JobRow[];
  const mark = db.prepare("UPDATE jobs SET state='lost', ended_at=?, lease_until=NULL WHERE id=? AND state='leased'");
  return late.filter((j) => Number(mark.run(now, j.id).changes) > 0);
}

/** Jobs of a kind that a machine holds right now. */
export function leasedCount(db: DatabaseSync, machineId: string, kinds: JobRow['kind'][]): number {
  const marks = kinds.map(() => '?').join(',');
  return (db.prepare(`SELECT count(*) AS n FROM jobs WHERE state='leased' AND machine_id=? AND kind IN (${marks})`).get(machineId, ...kinds) as { n: number }).n;
}
