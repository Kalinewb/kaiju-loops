// The test queue of one machine: the order queued checks jobs run in, where each one stands, and how long it may wait
// (docs/ARCHITECTURE.md section 5). The queue itself is read only; the one write is refreshTestWaits, which rewords a wait.
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../../shared/api.ts';
import { words } from '../../shared/words.ts';

export interface QueuedCheck {
  id: string;
  taskId: string | null;
  projectId: string;
  /** A Critical or repair task: it goes before all the others. */
  urgent: boolean;
  createdAt: number;
}

export interface QueueEntry {
  jobId: string;
  taskId: string | null;
  projectId: string;
  /** 1 is the next one to start. */
  position: number;
  /** Test runs that go before this one: the ones running now and the ones queued in front of it. */
  ahead: number;
  /** About how long until it starts. Null when nothing is in its way, or there is no history to tell from. */
  minutes: number | null;
  /** How many earlier test runs of the project the estimate rests on: how far to trust it. */
  samples: number;
  cause: Words & { code: 'waiting_tests' };
}

/** Critical and repair first, then oldest first. The id settles a tie, as it does when a job is leased. */
export function orderQueue<T extends Pick<QueuedCheck, 'id' | 'urgent' | 'createdAt'>>(jobs: readonly T[]): T[] {
  return [...jobs].sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Whole minutes until a job with `ahead` runs in front of it starts: each takes `medianMs`, shared between the slots.
 * Never 0 once there is a wait. Null when a slot is free for it, the machine has no test slot, or there is no history.
 */
export function estimateMinutes(ahead: number, medianMs: number | null, slots: number): number | null {
  if (medianMs === null || slots < 1 || ahead < slots) return null;
  return Math.max(1, Math.round((ahead * medianMs) / slots / 60_000));
}

export interface CauseDetail { medianMs?: number | null; samples?: number; slots?: number }

/** Why a test run has not started, in both wordings. Without an estimate, no minutes are named. */
export function queueCause(ahead: number, minutes: number | null, d: CauseDetail = {}): QueueEntry['cause'] {
  const parts = [ahead > 0 ? `${ahead} ahead` : 'next in line'];
  if (minutes !== null) parts.push(`about ${minutes} min`);
  const plain = ['Waiting for the tests', ...parts].join(' · ');
  const basis: string[] = [];
  if (d.slots !== undefined) basis.push(`test slots ${d.slots}`);
  if (d.medianMs === null) basis.push('no earlier check runs');
  else if (d.medianMs !== undefined) basis.push(`median ${Math.round(d.medianMs / 1000)} s over ${d.samples ?? 0} run(s)`);
  return { code: 'waiting_tests', plain, tech: `waiting for the tests · ${parts.join(' · ')}${basis.length ? ` (${basis.join(', ')})` : ''}` };
}

/**
 * How long each finished checks job of a project took: the sum of its commands. Commands answered from the pass cache
 * ran nothing, and a job that is still running or was lost has only part of its time, so none of these count.
 */
export function checkDurations(db: DatabaseSync, projectId: string): number[] {
  return (db.prepare(`SELECT sum(c.duration_ms) AS ms FROM check_runs c JOIN jobs j ON j.id = c.job_id
    WHERE j.project_id=? AND j.kind='checks' AND j.state IN ('done','failed') AND c.cached=0 AND c.duration_ms IS NOT NULL
    GROUP BY j.id`).all(projectId) as { ms: number }[]).map((r) => r.ms);
}

/** The queued checks jobs of a machine, in the order they should run. */
export function queuedChecks(db: DatabaseSync, machineId: string): QueuedCheck[] {
  const rows = db.prepare(`SELECT j.id, j.task_id, j.project_id, j.created_at, (t.kind = 'repair' OR t.priority = 'critical') AS urgent
    FROM jobs j LEFT JOIN tasks t ON t.id = j.task_id WHERE j.state='queued' AND j.kind='checks' AND j.machine_id=?`).all(machineId) as
    { id: string; task_id: string | null; project_id: string; created_at: number; urgent: number | null }[];
  return orderQueue(rows.map((r) => ({ id: r.id, taskId: r.task_id, projectId: r.project_id, urgent: r.urgent === 1, createdAt: r.created_at })));
}

/** Every waiting test run of a machine with its place, its estimate and its cause. */
export function testQueue(db: DatabaseSync, machineId: string): QueueEntry[] {
  const machine = db.prepare('SELECT test_slots FROM machines WHERE id=?').get(machineId) as { test_slots: number } | undefined;
  if (!machine) return [];
  const slots = machine.test_slots;
  const running = (db.prepare("SELECT count(*) AS n FROM jobs WHERE state='leased' AND kind='checks' AND machine_id=?").get(machineId) as { n: number }).n;
  const history = new Map<string, { medianMs: number | null; samples: number }>();
  const historyOf = (projectId: string) => {
    let h = history.get(projectId);
    if (!h) {
      const all = checkDurations(db, projectId);
      history.set(projectId, h = { medianMs: median(all), samples: all.length });
    }
    return h;
  };
  return queuedChecks(db, machineId).map((job, i) => {
    const ahead = running + i;
    const h = historyOf(job.projectId);
    const minutes = estimateMinutes(ahead, h.medianMs, slots);
    return { jobId: job.id, taskId: job.taskId, projectId: job.projectId, position: i + 1, ahead, minutes, samples: h.samples, cause: queueCause(ahead, minutes, { ...h, slots }) };
  });
}

/**
 * Tells every task of the machine that waits for a test run where it stands: rewrites the open waiting_tests phase in
 * place (same row, same start, so Insights time and the task's story do not change) with its place in line and the
 * estimate. 'Next in line' names no number, and no minutes are named without history. Call inside the caller's transaction.
 */
export function refreshTestWaits(db: DatabaseSync, machineId: string): void {
  const open = db.prepare("SELECT id FROM phases WHERE task_id=? AND phase='waiting_tests' AND ended_at IS NULL");
  const update = db.prepare('UPDATE phases SET cause_code=?, cause_tech=?, cause_plain=?, cause_plain_by=? WHERE id=?');
  for (const e of testQueue(db, machineId)) {
    if (!e.taskId) continue;
    const phases = open.all(e.taskId) as { id: string }[];
    if (phases.length !== 1) continue;
    const params: Record<string, number> = {};
    if (e.ahead > 0) params.ahead = e.ahead;
    if (e.minutes !== null) params.minutes = e.minutes;
    const w = words('waiting_tests', params);
    update.run(w.code, w.tech, w.plain, 'template', phases[0]!.id);
  }
}
