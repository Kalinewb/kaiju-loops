// A runner asks for work. Jobs already waiting for it come first (merge, then tests, then review); then, if it has an
// engineer slot, the best ready task that overlaps nothing running becomes a new attempt and its build job. Builds and
// reviews wait while their provider's limit lasts, and a task rests after a failure of the machine (hold.ts).
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PhaseSpec } from '../../shared/flow.ts';
import { pickNext } from '../../shared/pick.ts';
import type { PickTask, Priority } from '../../shared/pick.ts';
import type { ClaimRequest, ClaimedJob, JobPayload, ReviewPayload, Tier } from '../../shared/runner-api.ts';
import { applyEvent, ensureWaiting, getTask, inTransaction, setPhase } from './apply.ts';
import type { TaskRow } from './apply.ts';
import type { EngineContext, Outbox } from './context.ts';
import { providerHolds, showsHold, taskHold } from './hold.ts';
import type { ProviderHold } from './hold.ts';
import { getJob, leaseJob, leaseNext, leasedCount } from './jobs.ts';
import type { JobRow } from './jobs.ts';

interface MachineRow { id: string; engineer_slots: number; test_slots: number }
type ReadyRow = TaskRow & { goal_rank: number | null; severity: string | null; files: string };

const claimed = (job: JobRow): ClaimedJob => ({ id: job.id, lease_until: job.lease_until!, payload: JSON.parse(job.payload) as JobPayload });

/** The globs a task will touch, plus what its earlier attempts changed. */
function filesOf(db: DatabaseSync, t: { id: string; files: string }): string[] {
  const out = new Set<string>(JSON.parse(t.files) as string[]);
  for (const a of db.prepare('SELECT files_changed FROM attempts WHERE task_id=?').all(t.id) as { files_changed: string }[]) for (const f of JSON.parse(a.files_changed) as string[]) out.add(f);
  return [...out];
}

function toPick(db: DatabaseSync, t: ReadyRow): PickTask {
  return {
    id: t.id, title: t.title, kind: t.kind, priority: t.priority as Priority, severity: t.severity as Priority | null, queuePin: Number(t.queue_pin ?? 0),
    goalRank: t.goal_rank, files: filesOf(db, t), solo: t.solo === 1, since: t.stage_since,
  };
}

/** Takes the next queued job of these kinds for the machine, skipping (and losing) any that no longer fit their task. */
function takeQueued(ctx: EngineContext, ob: Outbox, machineId: string, kinds: JobRow['kind'][]): JobRow | null {
  for (let i = 0; i < 20; i++) {
    const job = leaseNext(ctx.db, { machineId, kinds, now: ctx.now(), leaseMs: ctx.leaseMs });
    if (!job) return null;
    if (job.kind === 'checks' && job.task_id) {
      // The test run starts now. A job whose task is no longer waiting for it is stale: hand it back as lost.
      if (!applyEvent(ctx, ob, job.task_id, { type: 'checks_started' }, job.attempt_id)) {
        ctx.db.prepare("UPDATE jobs SET state='lost', ended_at=?, lease_until=NULL WHERE id=?").run(ctx.now(), job.id);
        continue;
      }
    }
    return job;
  }
  return null;
}

/**
 * Takes the next queued review whose provider is not held, in the order of leaseNext. The others stay queued, and their
 * tasks say why they wait.
 */
function takeReview(ctx: EngineContext, machineId: string, holds: ProviderHold[]): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const queued = db.prepare("SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND kind='review' ORDER BY priority DESC, created_at ASC, id ASC").all(machineId) as unknown as JobRow[];
  let taken: JobRow | null = null;
  for (const job of queued) {
    const { provider_kind } = (JSON.parse(job.payload) as ReviewPayload).role;
    const hold = holds.find((h) => h.provider === provider_kind);
    const task = job.task_id ? getTask(db, job.task_id) : undefined;
    const show = (spec: PhaseSpec) => { if (task?.stage === 'review') setPhase(db, task, spec, now, job.attempt_id); };
    if (hold) show(hold.phase);
    else if (!taken) {
      leaseJob(db, job.id, now, ctx.leaseMs);
      taken = getJob(db, job.id)!;
      show({ phase: 'review' });
    } else if (task && showsHold(db, task.id)) show({ phase: 'waiting_review', cause: { code: 'waiting_review', params: {} } });
  }
  return taken;
}

/** Starts a new attempt for the best ready task this machine may take, or says nothing can start. */
function startAttempt(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[]): JobRow | null {
  const { db } = ctx;
  const loops = db.prepare(`SELECT l.project_id, l.engineers_max FROM loops l JOIN projects p ON p.id = l.project_id
    WHERE l.state='running' AND p.machine_id=? ORDER BY p.key`).all(machine.id) as { project_id: string; engineers_max: number }[];
  for (const loop of loops) {
    const all = db.prepare(`SELECT t.*, g.rank AS goal_rank FROM tasks t LEFT JOIN goals g ON g.id = t.goal_id
      WHERE t.project_id=? AND t.stage='ready' AND t.assignee_owner=0`).all(loop.project_id) as ReadyRow[];
    // Held tasks are set aside first, so no other wait is written over theirs.
    const ready: ReadyRow[] = [];
    for (const t of all) {
      const hold = taskHold(db, t, holds, ctx.now());
      if (hold) setPhase(db, t, hold.phase, ctx.now());
      else ready.push(t);
    }
    if (!ready.length) continue;
    const building = (db.prepare("SELECT count(*) AS n FROM tasks WHERE project_id=? AND stage IN ('building','review')").get(loop.project_id) as { n: number }).n;
    const max = Math.min(loop.engineers_max, machine.engineer_slots);
    if (building >= max) {
      for (const t of ready) setPhase(db, t, { phase: 'waiting_slot', cause: { code: 'waiting_slot', params: { busy: building, max } } }, ctx.now());
      continue;
    }
    // A task waits for the tasks it depends on to be merged.
    const open: ReadyRow[] = [];
    for (const t of ready) {
      const deps = db.prepare("SELECT d.dep_id FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=? AND x.stage <> 'merged' ORDER BY d.dep_id").all(t.id) as { dep_id: string }[];
      if (deps.length) setPhase(db, t, { phase: 'waiting_deps', cause: { code: 'waiting_deps', params: { deps: deps.map((d) => d.dep_id).join(', '), count: deps.length } } }, ctx.now());
      else open.push(t);
    }
    const running = (db.prepare("SELECT t.*, NULL AS goal_rank FROM tasks t WHERE t.project_id=? AND t.stage IN ('building','tests','review','merging')").all(loop.project_id) as ReadyRow[]).map((t) => toPick(db, t));
    const { task, skipped } = pickNext(open.map((t) => toPick(db, t)), running);
    for (const s of skipped) {
      const row = open.find((t) => t.id === s.task.id)!;
      setPhase(db, row, { phase: 'waiting_overlap', cause: { code: 'waiting_overlap', params: { other: s.other.id, otherTitle: s.other.title, files: s.on } } }, ctx.now());
    }
    if (!task) continue;
    // A task whose hold is over, but whose turn it is not yet, waits for its turn like any other.
    for (const t of open) {
      if (t.id !== task.id && !skipped.some((s) => s.task.id === t.id) && showsHold(db, t.id)) setPhase(db, t, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, ctx.now());
    }
    const row = open.find((t) => t.id === task.id)!;
    ensureWaiting(db, row);
    const person = row.assignee_person_id ? db.prepare('SELECT id, name, model_tier FROM people WHERE id=?').get(row.assignee_person_id) as { id: string; name: string; model_tier: Tier } | undefined : undefined;
    const n = ((db.prepare('SELECT max(n) AS n FROM attempts WHERE task_id=?').get(row.id) as { n: number | null }).n ?? 0) + 1;
    const attemptId = randomUUID();
    const t = applyEvent(ctx, ob, row.id, {
      type: 'claim', attemptId, n, machineId: machine.id, personId: person?.id ?? null, personName: person?.name, tier: row.model_tier ?? person?.model_tier ?? 'standard',
    });
    if (!t) continue;
    const job = db.prepare("SELECT * FROM jobs WHERE attempt_id=? AND kind='build' AND state='queued'").get(attemptId) as unknown as JobRow;
    leaseJob(db, job.id, ctx.now(), ctx.leaseMs);
    db.prepare('UPDATE machines SET state=? WHERE id=?').run('running', machine.id);
    return getJob(db, job.id)!;
  }
  return null;
}

/** What a runner gets when it asks. One job at a time, already leased to it. */
export function claimWork(ctx: EngineContext, machineId: string, req: ClaimRequest): ClaimedJob | null {
  return inTransaction(ctx, (ob) => {
    const { db } = ctx;
    const machine = db.prepare('SELECT id, engineer_slots, test_slots FROM machines WHERE id=?').get(machineId) as MachineRow | undefined;
    if (!machine) return null;
    const engineerFree = req.free_engineer_slots > 0 && leasedCount(db, machineId, ['build', 'review']) < machine.engineer_slots;
    const testFree = req.free_test_slots > 0 && leasedCount(db, machineId, ['checks']) < machine.test_slots;
    let job: JobRow | null = takeQueued(ctx, ob, machineId, ['merge']);
    if (!job && testFree) job = takeQueued(ctx, ob, machineId, ['checks']);
    if (!job && engineerFree) {
      const holds = providerHolds(db, machineId, ctx.now());
      job = takeReview(ctx, machineId, holds) ?? startAttempt(ctx, ob, machine, holds);
    }
    if (job) db.prepare("UPDATE machines SET state='running' WHERE id=?").run(machineId);
    return job ? claimed(job) : null;
  });
}
