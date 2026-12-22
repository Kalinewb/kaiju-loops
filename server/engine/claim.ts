// A runner asks for work. Jobs already waiting for it come first (merge, then tests); then, if it has an engineer slot: a
// queued round of the start talk (start-job.ts; its project has no running loop yet), a queued reading of a project that
// is being set up (read-job.ts), a waiting review, the lead of a loop
// whose time has come (lead-job.ts), the oldest task in triage for the product manager (triage.ts; for a paused loop, only
// its ideas), the oldest task that used
// up its tries to be split (split.ts), and the best ready task that overlaps nothing running, which becomes a new attempt
// and its build job. When none of these can start, the product manager of a loop whose queue runs low plans the next tasks from
// the goals (goals-job.ts). After that, an auditor, tester or designer whose time has come looks around (look-job.ts). Last of
// all, a failed try gets its plain words (plain-job.ts).
// Builds, reviews, the lead, triage, splits, that planning, that looking and those words wait while their provider's limit
// lasts, and a task rests after a failure of the machine (hold.ts), as does a review that did not finish.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { PhaseSpec } from '../../shared/flow.ts';
import { decidePace } from '../../shared/pace.ts';
import { PACE_MODES, decidePaceMode } from '../../shared/pace-modes.ts';
import type { PaceMode } from '../../shared/pace-modes.ts';
import { pickNext } from '../../shared/pick.ts';
import { RAMP_STEP_MIN, rampEngineers } from '../../shared/ramp.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { PickTask, Priority } from '../../shared/pick.ts';
import type { ClaimRequest, ClaimedJob, JobPayload, ProviderConnection, ReviewPayload, Tier } from '../../shared/runner-api.ts';
import { applyEvent, ensureWaiting, eventRow, getTask, inTransaction, setPhase } from './apply.ts';
import type { TaskRow } from './apply.ts';
import { chooseAssignee } from './assign.ts';
import type { Assignee } from './assign.ts';
import { takeBisect } from './bisect-job.ts';
import { busyEngineers } from './busy.ts';
import { endLostBatches, takeBatch } from './batch-job.ts';
import { takeDeploy } from './deploy-job.ts';
import { finishDueLoops } from './finish-by.ts';
import { goalsDue, startGoalsJob } from './goals-job.ts';
import type { EngineContext, Outbox } from './context.ts';
import { personProvider, providerHold, providerHolds, providerOfWork, reviewRetryHold, showsHold as showsLimitHold, taskHold } from './hold.ts';
import type { Hold, ProviderHold, WorkProvider } from './hold.ts';
import { getJob, leaseJob, leaseNext, leasedCount } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { providerKey } from './keys.ts';
import { leadDue, startLeadJob } from './lead-job.ts';
import { dueLookers, openLookJobs, startLookJob } from './look-job.ts';
import { editsKey } from './machines.ts';
import { startPlainJob } from './plain-job.ts';
import { reviewRoleNow } from './payload.ts';
import { nextSplitTask, openSplitJobs, startSplitJob } from './split.ts';
import { PAUSED_SHAPINGS_MAX, nextTriageTask, openTriageJobs, pausedShapings, personOfTemplate, pmPerson, shapesWhilePaused, startTriageJob } from './triage.ts';
import { queuedChecks } from './queue.ts';
import { READ_JOBS } from './read-job.ts';
import { START_JOBS, START_SETTING_UP, moveStartJob } from './start-job.ts';
import { storedList } from './stored-list.ts';
import { systemEvent } from './system-event.ts';

interface MachineRow { id: string; engineer_slots: number; test_slots: number }
type ReadyRow = TaskRow & { goal_rank: number | null; severity: string | null; files: string };

interface HandedProvider { id: string; kind: string; base_url: string | null }

/**
 * The AI provider a build, review, triage, split, lead, goals, look-around, start, read or plain-words job is run with: the provider
 * of the person the job is for, when it is the kind the job names. A review, triage, split, lead, goals or look-around job names
 * that person in its payload; a start job, a read job and a plain-words job name the provider itself; a build, and a review queued before
 * reviews named one, is for the task's assigned person. Other jobs, and a job whose provider is not known, give undefined.
 */
function providerOfJob(db: DatabaseSync, job: JobRow, payload: JobPayload): HandedProvider | undefined {
  if (payload.kind === 'checks' || payload.kind === 'merge' || payload.kind === 'batch' || payload.kind === 'bisect' || payload.kind === 'deploy' || !payload.role.provider_kind) return undefined;
  const sql = `SELECT v.id, v.kind, v.base_url FROM people p JOIN providers v ON v.id = p.provider_id`;
  const provider = (payload.kind === 'role' && (payload.role_name === 'start' || payload.role_name === 'read' || payload.role_name === 'plain')
    ? db.prepare('SELECT id, kind, base_url FROM providers WHERE id=?').get(payload.provider_id)
    : payload.kind === 'role' || (payload.kind === 'review' && payload.person_id !== undefined)
    ? payload.person_id ? db.prepare(`${sql} WHERE p.id=?`).get(payload.person_id) : undefined
    : job.task_id ? db.prepare(`SELECT v.id, v.kind, v.base_url FROM tasks t JOIN people p ON p.id = t.assignee_person_id JOIN providers v ON v.id = p.provider_id
        WHERE t.id=?`).get(job.task_id) : undefined) as HandedProvider | undefined;
  return provider?.kind === payload.role.provider_kind ? provider : undefined;
}

/**
 * The job as the runner gets it, with where its provider is and the key to get in: both are read now and never written to a
 * row. Which provider that was is written to the stored payload, once, so that the run's cost and limit stay with it even
 * when the person is moved to another while the job runs.
 */
function claimed(ctx: EngineContext, job: JobRow): ClaimedJob {
  const payload = JSON.parse(job.payload) as ClaimedJob['payload'];
  const provider = providerOfJob(ctx.db, job, payload);
  if (!provider) return { id: job.id, lease_until: job.lease_until!, payload };
  ctx.db.prepare("UPDATE jobs SET payload = json_insert(payload, '$.provider_id', ?) WHERE id=?").run(provider.id, job.id);
  const base_url = provider.base_url?.trim();
  const api_key = providerKey(ctx.dataDir, provider.id);
  const connection: ProviderConnection | undefined = base_url || api_key ? { ...(base_url ? { base_url } : {}), ...(api_key ? { api_key } : {}) } : undefined;
  return { id: job.id, lease_until: job.lease_until!, payload, ...(connection ? { connection } : {}) };
}

/** The globs a task will touch, plus what its earlier attempts changed. */
function filesOf(db: DatabaseSync, t: { id: string; files: string }): string[] {
  const out = new Set<string>(storedList(t.files));
  for (const a of db.prepare('SELECT files_changed FROM attempts WHERE task_id=?').all(t.id) as { files_changed: string }[]) for (const f of storedList(a.files_changed)) out.add(f);
  return [...out];
}

function toPick(db: DatabaseSync, t: ReadyRow): PickTask {
  return {
    id: t.id, title: t.title, kind: t.kind, priority: t.priority as Priority, severity: t.severity as Priority | null, queuePin: Number(t.queue_pin ?? 0),
    goalRank: t.goal_rank, files: filesOf(db, t), solo: t.solo === 1, since: t.stage_since,
  };
}

const WEEK_MS = 7 * 86_400_000;
const FIVE_HOURS_MS = 5 * 3_600_000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A time as a person reads it: HH:MM in the server's local time, rounded up to the minute, with the weekday when it is not today. */
export function localTime(ms: number, now: number): string {
  const d = new Date(Math.ceil(ms / 60_000) * 60_000);
  const hhmm = timeOfDay(Math.ceil(ms / 60_000) * 60_000);
  return d.toDateString() === new Date(now).toDateString() ? hhmm : `${hhmm} on ${WEEKDAYS[d.getDay()]}`;
}

/**
 * The latest figure of a window for the work's provider. For work that names a kind but no provider, the latest of that
 * kind; for no kind either, the highest of each provider's latest. Needs a reset time. A sample provider's figures are made
 * up (sample-runs.ts), so they never hold real work.
 */
function latestSample(db: DatabaseSync, work: WorkProvider, window: 'week' | 'five_hour'): { used_pct: number; resets_at: number } | undefined {
  const row = work.id !== null
    ? db.prepare(`SELECT s.used_pct, s.resets_at FROM limit_samples s
        WHERE s.provider_id=? AND s."window"=? AND s.provider_id NOT LIKE 'sample-%' ORDER BY s.at DESC, s.rowid DESC LIMIT 1`).get(work.id, window)
    : work.kind !== null
    ? db.prepare(`SELECT s.used_pct, s.resets_at FROM limit_samples s JOIN providers p ON p.id = s.provider_id
        WHERE p.kind=? AND s."window"=? AND p.id NOT LIKE 'sample-%' ORDER BY s.at DESC, s.rowid DESC LIMIT 1`).get(work.kind, window)
    : db.prepare(`SELECT s.used_pct, s.resets_at FROM limit_samples s WHERE s."window"=? AND s.resets_at IS NOT NULL AND s.provider_id NOT LIKE 'sample-%'
        AND s.rowid = (SELECT x.rowid FROM limit_samples x WHERE x.provider_id = s.provider_id AND x."window"=? ORDER BY x.at DESC, x.rowid DESC LIMIT 1)
        ORDER BY s.used_pct DESC LIMIT 1`).get(window, window);
  const r = row as { used_pct: number; resets_at: number | null } | undefined;
  return r && r.resets_at !== null ? { used_pct: r.used_pct, resets_at: r.resets_at } : undefined;
}

const isPaceMode = (goal: string): goal is PaceMode => (PACE_MODES as readonly string[]).includes(goal);

/**
 * Must new build or review work for this provider wait for the loop's pace line? A 'fast' or 'steady' loop follows the weekly
 * share (shared/pace.ts); a loop on one of the four pace modes follows its own line (shared/pace-modes.ts): the 5-hour window
 * for Steady and Leave room for me, the week for Make the week last. No figure, no reset time or a window that has ended
 * holds nothing. A loop that waits for the plan's own reset is shown as a usage limit.
 */
function paceHold(ctx: EngineContext, projectId: string, work: WorkProvider): Hold | undefined {
  const { db } = ctx;
  const now = ctx.now();
  const loop = db.prepare('SELECT goal, week_share FROM loops WHERE id=?').get(projectId) as { goal: string; week_share: number } | undefined;
  if (!loop) return undefined;
  if (isPaceMode(loop.goal)) return modeHold(db, now, loop.goal, work);
  const sample = latestSample(db, work, 'week');
  if (!sample || now >= sample.resets_at) return undefined;
  const d = decidePace({ goal: loop.goal as 'fast' | 'steady', weekSharePct: loop.week_share, now, week: { startsAt: sample.resets_at - WEEK_MS, resetsAt: sample.resets_at }, usedPct: sample.used_pct });
  if (d.run || !d.cause) return undefined;
  // No time to name (a share of nothing): the sample itself stops holding when its week ends.
  const until = d.until ?? sample.resets_at;
  if (d.cause.code === 'waiting_limit') return { until, phase: { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: { window: 'week', until: localTime(until, now) } } } };
  const { used, share, next } = d.cause.params;
  return { until, phase: { phase: 'waiting_start', cause: { code: 'waiting_pace', params: { used, share, next: next === undefined ? undefined : localTime(next, now) } } } };
}

/** The hold of a loop on one of the four pace modes. Provider limit holds are `holds`' business, so no limitHitUntil is passed. */
function modeHold(db: DatabaseSync, now: number, mode: PaceMode, work: WorkProvider): Hold | undefined {
  const w = latestSample(db, work, 'week');
  const f = latestSample(db, work, 'five_hour');
  const d = decidePaceMode({
    mode, now,
    ...(w && { week: { startsAt: w.resets_at - WEEK_MS, resetsAt: w.resets_at, usedPct: w.used_pct } }),
    ...(f && { fiveHour: { startsAt: f.resets_at - FIVE_HOURS_MS, resetsAt: f.resets_at, usedPct: f.used_pct } }),
  });
  if (d.run || !d.cause) return undefined;
  const window = d.window ?? (mode === 'week' ? 'week' : 'five_hour');
  // The reset of the window that caused the wait, when the rule names no time.
  const until = d.until ?? (window === 'week' ? w : f)?.resets_at ?? now;
  if (d.cause.code === 'waiting_limit') return { until, phase: { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: { window: d.window ?? 'week', until: localTime(until, now) } } } };
  const { used, share, next } = d.cause.params;
  return { until, phase: { phase: 'waiting_start', cause: { code: 'waiting_pace', params: { used, share, next: next === undefined ? undefined : localTime(next, now), window: d.window === 'five_hour' ? 'five_hour' : undefined } } } };
}

/** The wait of a task whose person uses a kind that this machine reported as unable to edit: no build can start for it. */
function readerHold(db: DatabaseSync, machineId: string, personId: string | null | undefined): PhaseSpec | undefined {
  if (!personId) return undefined;
  const p = db.prepare('SELECT p.name, v.kind FROM people p JOIN providers v ON v.id = p.provider_id WHERE p.id=?').get(personId) as { name: string; kind: string } | undefined;
  if (!p) return undefined;
  const reported = db.prepare('SELECT value FROM settings WHERE key=?').get(editsKey(machineId, p.kind)) as { value: string } | undefined;
  return reported?.value === '0' ? { phase: 'waiting_start', cause: { code: 'waiting_reader', params: { person: p.name, kind: p.kind } } } : undefined;
}

/** Does the task still show a hold, a pace wait or a reader wait included? Asked once the hold is over, so that a wait never names a time that has passed. */
const showsHold = (db: DatabaseSync, taskId: string): boolean =>
  showsLimitHold(db, taskId) || db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code IN ('waiting_pace','waiting_reader','waiting_red')").get(taskId) !== undefined;

/** Does the task still say its computer stopped answering? A review queued again after a lost lease does, until that computer asks for work. */
const showsAsleep = (db: DatabaseSync, taskId: string): boolean => db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code='asleep'").get(taskId) !== undefined;

/** Of two holds, the one that lasts longer. */
const longer = (a: Hold | undefined, b: Hold | undefined): Hold | undefined => (a && b ? (b.until > a.until ? b : a) : a ?? b);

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
 * The oldest queued round of the start talk for this machine, else one that moves here because its own machine has gone away.
 * The owner is waiting for it and no loop is running for it, so it waits for nothing but a free engineer slot. A round of a
 * project whose setup is finished is not handed out: nobody reads its answer, so nothing is spent on it. The job stays
 * queued, and Undo of the finish makes it handed out again.
 */
function takeStart(ctx: EngineContext, ob: Outbox, machineId: string): JobRow | null {
  const next = ctx.db.prepare(`SELECT id FROM jobs WHERE state='queued' AND machine_id=? AND ${START_JOBS} AND ${START_SETTING_UP} ORDER BY created_at, rowid LIMIT 1`).get(machineId) as { id: string } | undefined;
  const id = next?.id ?? moveStartJob(ctx, machineId);
  return id ? handOut(ctx, ob, id) : null;
}

/**
 * The oldest queued reading of a project for this machine (read-job.ts). As for the start talk, the owner is waiting and no
 * loop is running, and a project whose setup is finished is not read. It never moves: the owner asks again instead.
 */
function takeRead(ctx: EngineContext, ob: Outbox, machineId: string): JobRow | null {
  const next = ctx.db.prepare(`SELECT id FROM jobs WHERE state='queued' AND machine_id=? AND ${READ_JOBS} AND ${START_SETTING_UP} ORDER BY created_at, rowid LIMIT 1`).get(machineId) as { id: string } | undefined;
  return next ? handOut(ctx, ob, next.id) : null;
}

/** Leases a queued job of a project that is being set up, and tells the screens that wait for it. */
function handOut(ctx: EngineContext, ob: Outbox, jobId: string): JobRow {
  leaseJob(ctx.db, jobId, ctx.now(), ctx.leaseMs);
  ob.add('loops');
  return getJob(ctx.db, jobId)!;
}

/**
 * Writes who reviews as it is now into a queued review, so that moving the Reviewer to another AI provider sends that
 * provider's model to that provider. A review queued before reviews named a person is left as it is.
 */
function refreshReviewer(db: DatabaseSync, job: JobRow, payload: ReviewPayload): void {
  if (payload.person_id === undefined || !job.task_id || !job.attempt_id) return;
  const current = reviewRoleNow(db, job.task_id, job.attempt_id);
  if (!current) return;
  delete payload.instructions;
  Object.assign(payload, current);
  db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), job.id);
}

/**
 * Takes the next queued review whose provider is not held (by a usage limit or by the pace) and that does not rest after a
 * run that did not finish, in the order of leaseNext. The others stay queued, and their tasks say why they wait. The tasks
 * whose review is held are added to `held`: they take no engineer. Each is judged, and handed out, for the Reviewer as they
 * are now. With `free` false no engineer can start: nothing is taken, and the reviews still say why they wait.
 */
function takeReview(ctx: EngineContext, machineId: string, holds: ProviderHold[], held: Set<string>, free = true): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const queued = db.prepare("SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND kind='review' ORDER BY priority DESC, created_at ASC, id ASC").all(machineId) as unknown as JobRow[];
  let taken: JobRow | null = null;
  for (const job of queued) {
    const payload = JSON.parse(job.payload) as ReviewPayload;
    const task = job.task_id ? getTask(db, job.task_id) : undefined;
    refreshReviewer(db, job, payload);
    // Who reviews: the person the job names; a review queued before reviews named one is for the task's assigned person.
    const provider = providerOfWork(db, payload.person_id !== undefined ? payload.person_id : task?.assignee_person_id, payload.role.provider_kind);
    const hold = longer(longer(providerHold(holds, provider), paceHold(ctx, job.project_id, provider)), job.attempt_id ? reviewRetryHold(db, job.attempt_id, now) : undefined);
    const show = (spec: PhaseSpec) => { if (task?.stage === 'review') setPhase(db, task, spec, now, job.attempt_id); };
    if (hold) { show(hold.phase); if (job.task_id) held.add(job.task_id); }
    else if (free && !taken) {
      leaseJob(db, job.id, now, ctx.leaseMs);
      taken = getJob(db, job.id)!;
      show({ phase: 'review' });
    } else if (task && (showsHold(db, task.id) || showsAsleep(db, task.id))) show({ phase: 'waiting_review', cause: { code: 'waiting_review', params: {} } });
  }
  return taken;
}

type RampLoop = { engineers_max: number; goal: string; started_at: number | null };
/** A loop with no stored start (started before schema 8), and the goals 'full' and 'fast', never ramp: they keep their whole count. */
const fullByRule = (loop: RampLoop): boolean => loop.goal === 'full' || loop.goal === 'fast' || loop.started_at === null;
export const loopRamp = (ctx: Pick<EngineContext, 'now'>, loop: RampLoop) =>
  rampEngineers({ max: loop.engineers_max, since: loop.started_at, now: ctx.now(), full: fullByRule(loop) });
/**
 * Says in the project's history that the gradual start let one more engineer work: one 'ramp' line for each count a start
 * reaches (the first engineer is no news, so from two). The count never passes what the machine takes at once: when its
 * engineer slots are fewer than the loop's engineers, the line that reaches them says so. The same start (the loop's
 * `started_at`) and count never write a second line, however often a runner asks; a loop started again has a new
 * `started_at` and so writes its steps again. A loop on the goals 'full' and 'fast', or with no stored start, never ramps
 * and writes nothing. The decision itself is not touched: this only records it.
 */
function recordRamp(ctx: EngineContext, projectId: string, loop: RampLoop, machine: MachineRow, ramp: ReturnType<typeof loopRamp>): void {
  const { db } = ctx;
  const cap = Math.min(loop.engineers_max, machine.engineer_slots);
  const shown = Math.min(ramp.allowed, cap);
  if (fullByRule(loop) || shown < 2) return;
  if (db.prepare("SELECT 1 FROM events WHERE project_id=? AND kind='ramp' AND json_extract(data, '$.started') = ? AND json_extract(data, '$.allowed') = ?")
    .get(projectId, loop.started_at, shown)) return;
  const text = shown < cap ? words('ramp_step', { allowed: shown, max: cap })
    : cap < loop.engineers_max ? words('ramp_full_slots', { allowed: cap, max: loop.engineers_max })
    : words('ramp_full', { max: loop.engineers_max });
  systemEvent(db, { at: ctx.now(), projectId, taskId: null, kind: 'ramp', text, data: { started: loop.started_at, allowed: shown } });
}

/**
 * How many engineers a loop may have at work now: its own count, the machine's slots and, for a loop that has just started, the
 * ramp (shared/ramp.ts: one more every few minutes). A loop with no stored start (started before schema 8), and the goals
 * 'full' and 'fast', keep their whole count. Builds, triage, splits, the lead, the goals planning and the looking around all measure against this one limit.
 */
const engineerLimit = (ctx: EngineContext, loop: RampLoop, machine: MachineRow): number =>
  Math.min(loop.engineers_max, machine.engineer_slots, loopRamp(ctx, loop).allowed);

/**
 * Gives the lead of a running loop on this machine its job when it is due (lead-job.ts), as a job that takes an engineer slot.
 * Not while the project's engineers are all busy, or while the lead's provider is held by a usage limit or by the pace (the
 * holds that stop a build stop this too). The lead has no task, so no task shows a wait for it.
 */
function takeLead(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  const loops = db.prepare(`SELECT l.project_id, l.engineers_max, l.goal, l.started_at FROM loops l JOIN projects p ON p.id = l.id
    WHERE l.state='running' AND p.machine_id=? ORDER BY p.key`).all(machine.id) as { project_id: string; engineers_max: number; goal: string; started_at: number | null }[];
  for (const loop of loops) {
    if (!leadDue(db, loop.project_id, ctx.now())) continue;
    const lead = personOfTemplate(db, loop.project_id, 'lead');
    const provider = providerOfWork(db, lead.id, lead.role.provider_kind);
    if (providerHold(holds, provider) || paceHold(ctx, loop.project_id, provider)) continue;
    const building = busyEngineers(db, loop.project_id, held, 'lead');
    if (building >= engineerLimit(ctx, loop, machine)) continue;
    const job = startLeadJob(ctx, ob, loop.project_id, machine.id);
    if (job) return job;
  }
  return null;
}

/**
 * Gives the oldest task in triage of a running loop on this machine to the product manager, as a job that takes an engineer
 * slot. Not while the project has a triage job open, while its engineers are all busy, or while the product manager's
 * provider is held by a usage limit or by the pace (the holds that stop a build stop this too).
 *
 * A paused project's ideas are shaped too (triage.ts, shapesWhilePaused), under the same holds and its own limit, but only
 * when no running loop on this machine has a task to shape. Only its ideas: nothing else in its triage is taken. The
 * gradual start belongs to a running loop, so it is not asked here.
 */
function takeTriage(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  const loops = (states: string) => db.prepare(`SELECT l.project_id, l.engineers_max, l.goal, l.started_at FROM loops l JOIN projects p ON p.id = l.id
    WHERE l.state IN (${states}) AND p.machine_id=? ORDER BY p.key`).all(machine.id) as { project_id: string; engineers_max: number; goal: string; started_at: number | null }[];
  const take = (loop: ReturnType<typeof loops>[number], paused: boolean): JobRow | null => {
    if (openTriageJobs(db, loop.project_id) > 0) return null;
    const pm = pmPerson(db, loop.project_id);
    const provider = providerOfWork(db, pm.id, pm.role.provider_kind);
    if (providerHold(holds, provider) || paceHold(ctx, loop.project_id, provider)) return null;
    const limit = paused ? Math.min(loop.engineers_max, machine.engineer_slots) : engineerLimit(ctx, loop, machine);
    if (busyEngineers(db, loop.project_id, held, 'triage') >= limit) return null;
    const task = nextTriageTask(db, loop.project_id, ctx.now(), paused);
    return task ? startTriageJob(ctx, ob, task, machine.id, paused) : null;
  };
  const running = loops("'running'");
  for (const loop of running) {
    const job = take(loop, false);
    if (job) return job;
  }
  // Running loops come first.
  if (running.some((l) => nextTriageTask(db, l.project_id, ctx.now()))) return null;
  for (const loop of loops("'stopped','stopping'")) {
    if (!shapesWhilePaused(db, loop.project_id) || pausedShapings(db, loop.project_id, ctx.now()) >= PAUSED_SHAPINGS_MAX) continue;
    const job = take(loop, true);
    if (job) return job;
  }
  return null;
}

/**
 * Gives the oldest task that used up its tries to the product manager to be split, as a job that takes an engineer slot. The
 * rules are triage's: a running loop on this machine, not while the project has a split job open, while its engineers are all
 * busy, or while the product manager's provider is held by a usage limit or by the pace.
 */
function takeSplit(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  const loops = db.prepare(`SELECT l.project_id, l.engineers_max, l.goal, l.started_at FROM loops l JOIN projects p ON p.id = l.id
    WHERE l.state='running' AND p.machine_id=? ORDER BY p.key`).all(machine.id) as { project_id: string; engineers_max: number; goal: string; started_at: number | null }[];
  for (const loop of loops) {
    if (openSplitJobs(db, loop.project_id) > 0) continue;
    const pm = pmPerson(db, loop.project_id);
    const provider = providerOfWork(db, pm.id, pm.role.provider_kind);
    if (providerHold(holds, provider) || paceHold(ctx, loop.project_id, provider)) continue;
    const building = busyEngineers(db, loop.project_id, held, 'split');
    if (building >= engineerLimit(ctx, loop, machine)) continue;
    const task = nextSplitTask(db, loop.project_id, ctx.now());
    const job = task && startSplitJob(ctx, ob, task, machine.id);
    if (job) return job;
  }
  return null;
}

/**
 * Starts a new attempt for the best ready task this machine may take, or says nothing can start. `leased` is the number of
 * engineer jobs already leased to the machine when that alone fills its stored slots (the owner may have lowered them below the
 * work running), or all of them when the runner reports none free: then nothing starts, but each ready task is marked just as it is when its project's engineers are all busy.
 */
function startAttempt(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>, leased?: number): JobRow | null {
  const { db } = ctx;
  const loops = db.prepare(`SELECT l.project_id, l.engineers_max, l.goal, l.started_at FROM loops l JOIN projects p ON p.id = l.id
    WHERE l.state='running' AND p.machine_id=? ORDER BY p.key`).all(machine.id) as { project_id: string; engineers_max: number; goal: string; started_at: number | null }[];
  for (const loop of loops) {
    const all = db.prepare(`SELECT t.*, g.rank AS goal_rank FROM tasks t LEFT JOIN goals g ON g.id = t.goal_id
      WHERE t.project_id=? AND t.stage='ready' AND t.assignee_owner=0`).all(loop.project_id) as ReadyRow[];
    // While the main line is red, a project in development or maintained starts only Critical and repair tasks.
    const proj = db.prepare('SELECT name, stage, red_since FROM projects WHERE id=?').get(loop.project_id) as { name: string; stage: string; red_since: number | null };
    const redHeld = proj.red_since !== null && proj.stage !== 'prototype';
    // Held tasks are set aside first, so no other wait is written over theirs.
    const ready: ReadyRow[] = [];
    for (const t of all) {
      if (redHeld && t.priority !== 'critical' && t.kind !== 'repair') {
        const started = setPhase(db, t, { phase: 'waiting_red', cause: { code: 'waiting_red', params: { project: proj.name, since: localTime(proj.red_since!, ctx.now()) } } }, ctx.now());
        // The wait really began now (not a repeat claim): its own history shows it, as it shows its end.
        if (started) eventRow(db, { at: ctx.now(), projectId: t.project_id, taskId: t.id, actorKind: 'system', actorId: null, kind: 'red', text: { code: 'red_wait_started', params: { project: proj.name } }, data: { red_since: proj.red_since } });
        continue;
      }
      // The hold is judged for the person who will really build it: the one the rules of "Who gets what" pick (a read only),
      // or the task's own person when they pick nobody. Else a task sent to a held provider would start a build that must fail.
      const personId = chooseAssignee(db, t)?.person.id ?? t.assignee_person_id;
      const hold = longer(taskHold(db, { id: t.id, assignee_person_id: personId }, holds, ctx.now()), paceHold(ctx, t.project_id, personProvider(db, personId)));
      const reader = hold ? undefined : readerHold(db, machine.id, personId);
      if (hold) setPhase(db, t, hold.phase, ctx.now());
      else if (reader) setPhase(db, t, reader, ctx.now());
      else ready.push(t);
    }
    // The gradual start is worked out before the loop is skipped for having nothing ready, so its steps reach the history even then.
    const ramp = loopRamp(ctx, loop);
    recordRamp(ctx, loop.project_id, loop, machine, ramp);
    if (!ready.length) continue;
    // A review held by a limit or by the pace takes no engineer; one that is running, or queued only for a free slot, does. So does a triage, split, lead, goals or look-around run.
    const building = Math.max(busyEngineers(db, loop.project_id, held), leased ?? 0);
    const max = Math.min(loop.engineers_max, machine.engineer_slots);
    if (building >= max) {
      // Never "3 of 1 busy": slots lowered below the work running show as all busy.
      for (const t of ready) setPhase(db, t, { phase: 'waiting_slot', cause: { code: 'waiting_slot', params: { busy: Math.min(building, max), max } } }, ctx.now());
      continue;
    }
    // A loop that has just started adds engineers one at a time (shared/ramp.ts). A loop with no stored start (started before
    // schema 8), and the goals 'full' and 'fast', keep their whole count.
    if (building >= ramp.allowed && ramp.allowed < max) {
      for (const t of ready) setPhase(db, t, { phase: 'waiting_slot', cause: { code: 'ramp_growing', params: { allowed: ramp.allowed, max, step: RAMP_STEP_MIN, next: timeOfDay(ramp.nextAt!) } } }, ctx.now());
      continue;
    }
    // A task waits for the tasks it depends on to be merged.
    const open: ReadyRow[] = [];
    for (const t of ready) {
      const deps = db.prepare("SELECT d.dep_id FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=? AND x.stage <> 'merged' ORDER BY d.dep_id").all(t.id) as { dep_id: string }[];
      if (deps.length) setPhase(db, t, { phase: 'waiting_deps', cause: { code: 'waiting_deps', params: { deps: deps.map((d) => d.dep_id).join(', '), count: deps.length } } }, ctx.now());
      else open.push(t);
    }
    // A finished change held for the owner's OK still counts as running work: its merge is coming, so a task on the same files must
    // not start now. A task held for any other reason (stopped, too big, a question) does not count.
    const running = (db.prepare(`SELECT t.*, NULL AS goal_rank FROM tasks t WHERE t.project_id=? AND (t.stage IN ('building','tests','review','merging')
      OR (t.stage='held' AND EXISTS (SELECT 1 FROM phases ph WHERE ph.task_id=t.id AND ph.ended_at IS NULL AND ph.cause_code='held_for_ok')))`).all(loop.project_id) as ReadyRow[]).map((t) => toPick(db, t));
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
    // The rules of "Who gets what" pick the person, the tier they ask for and the reason. With nobody to give the task to, it
    // keeps whoever it has. The rule's tier is not written to the task, so the next attempt is judged again.
    const chosen = chooseAssignee(db, row);
    const person = chosen?.person ?? (row.assignee_person_id ? db.prepare('SELECT id, name, model_tier FROM people WHERE id=?').get(row.assignee_person_id) as Assignee | undefined : undefined);
    const n = ((db.prepare('SELECT max(n) AS n FROM attempts WHERE task_id=?').get(row.id) as { n: number | null }).n ?? 0) + 1;
    const attemptId = randomUUID();
    const t = applyEvent(ctx, ob, row.id, {
      type: 'claim', attemptId, n, machineId: machine.id, personId: person?.id ?? null, personName: person?.name, tier: row.model_tier ?? chosen?.ruleTier ?? person?.model_tier ?? 'standard',
      ...(chosen ? { reason: chosen.reason } : {}),
    });
    if (!t) continue;
    const job = db.prepare("SELECT * FROM jobs WHERE attempt_id=? AND kind='build' AND state='queued'").get(attemptId) as unknown as JobRow;
    leaseJob(db, job.id, ctx.now(), ctx.leaseMs);
    db.prepare('UPDATE machines SET state=? WHERE id=?').run('running', machine.id);
    return getJob(db, job.id)!;
  }
  return null;
}

/**
 * Asks the product manager of a running loop on this machine for the next tasks when that is due (goals-job.ts), as a job that
 * takes an engineer slot. It comes after every other engineer job, so planning never goes before work that can start now. Not
 * while the project's engineers are all busy, or while the product manager's provider is held by a usage limit or by the pace.
 */
function takeGoals(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  const loops = db.prepare(`SELECT l.project_id, l.engineers_max, l.goal, l.started_at FROM loops l JOIN projects p ON p.id = l.id
    WHERE l.state='running' AND p.machine_id=? ORDER BY p.key`).all(machine.id) as { project_id: string; engineers_max: number; goal: string; started_at: number | null }[];
  for (const loop of loops) {
    if (!goalsDue(db, loop.project_id, ctx.now())) continue;
    const pm = pmPerson(db, loop.project_id);
    const provider = providerOfWork(db, pm.id, pm.role.provider_kind);
    if (providerHold(holds, provider) || paceHold(ctx, loop.project_id, provider)) continue;
    if (busyEngineers(db, loop.project_id, held, 'goals') >= engineerLimit(ctx, loop, machine)) continue;
    const job = startGoalsJob(ctx, ob, loop.project_id, machine.id);
    if (job) return job;
  }
  return null;
}

/**
 * Gives an auditor, tester or designer of a running loop on this machine their look-around when their time has come
 * (look-job.ts), as a job that takes an engineer slot. It comes after every other engineer job, so it never takes a place from
 * building work. One is open for a project at a time. Not while the project's engineers are all busy; a person whose provider
 * is held by a usage limit or by the pace is passed over.
 */
function takeLook(ctx: EngineContext, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  const loops = db.prepare(`SELECT l.project_id, l.engineers_max, l.goal, l.started_at FROM loops l JOIN projects p ON p.id = l.id
    WHERE l.state='running' AND p.machine_id=? ORDER BY p.key`).all(machine.id) as { project_id: string; engineers_max: number; goal: string; started_at: number | null }[];
  for (const loop of loops) {
    if (openLookJobs(db, loop.project_id) > 0) continue;
    if (busyEngineers(db, loop.project_id, held, 'look') >= engineerLimit(ctx, loop, machine)) continue;
    for (const person of dueLookers(db, loop.project_id, ctx.now())) {
      const provider = providerOfWork(db, person.id, person.role.provider_kind);
      if (providerHold(holds, provider) || paceHold(ctx, loop.project_id, provider)) continue;
      const job = startLookJob(ctx, loop.project_id, person, machine.id);
      if (job) return job;
    }
  }
  return null;
}

/** What a runner gets when it asks. One job at a time, already leased to it. */
export function claimWork(ctx: EngineContext, machineId: string, req: ClaimRequest): ClaimedJob | null {
  return inTransaction(ctx, (ob) => {
    const { db } = ctx;
    const machine = db.prepare('SELECT id, engineer_slots, test_slots FROM machines WHERE id=?').get(machineId) as MachineRow | undefined;
    if (!machine) return null;
    if (finishDueLoops(db, ctx.now()).length) ob.add('loops');
    endLostBatches(ctx);
    const engineerLeased = leasedCount(db, machineId, ['build', 'review', 'role']);
    const engineerFree = req.free_engineer_slots > 0 && engineerLeased < machine.engineer_slots;
    const testFree = req.free_test_slots > 0 && leasedCount(db, machineId, ['checks', 'batch', 'bisect', 'deploy']) < machine.test_slots;
    let job: JobRow | null = takeQueued(ctx, ob, machineId, ['merge']);
    if (!job && testFree) {
      job = takeQueued(ctx, ob, machineId, ['checks']);
      // The whole suite on the main line waits for the tests of tasks: it is offered only when no checks job is queued.
      if (!job && queuedChecks(ctx.db, machineId).length === 0) job = takeBisect(ctx, ob, machine) ?? takeBatch(ctx, ob, machine) ?? takeDeploy(ctx, ob, machine);
    }
    if (!job && engineerFree) {
      const holds = providerHolds(db, machineId, ctx.now());
      const held = new Set<string>();
      job = takeStart(ctx, ob, machineId) ?? takeRead(ctx, ob, machineId) ?? takeReview(ctx, machineId, holds, held) ?? takeLead(ctx, ob, machine, holds, held) ?? takeTriage(ctx, ob, machine, holds, held) ?? takeSplit(ctx, ob, machine, holds, held) ?? startAttempt(ctx, ob, machine, holds, held) ?? takeGoals(ctx, ob, machine, holds, held) ?? takeLook(ctx, machine, holds, held)
        ?? startPlainJob(ctx, machineId, (projectId, work) => !!(providerHold(holds, work) ?? paceHold(ctx, projectId, work)));
    }
    // No engineer can start: the stored slots are used up (the owner lowered them) or the runner itself reports none free. The
    // queued reviews and the ready tasks still say why they wait. A runner with no free slot has every one of the machine's slots busy.
    if (!job && !engineerFree) {
      const holds = providerHolds(db, machineId, ctx.now());
      const held = new Set<string>();
      takeReview(ctx, machineId, holds, held, false);
      startAttempt(ctx, ob, machine, holds, held, req.free_engineer_slots > 0 ? engineerLeased : Math.max(engineerLeased, machine.engineer_slots));
    }
    if (job) db.prepare("UPDATE machines SET state='running' WHERE id=?").run(machineId);
    return job ? claimed(ctx, job) : null;
  });
}
