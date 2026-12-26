// A runner asks for work. Jobs already waiting for it come first (merge, then tests); then, if it has an engineer slot: a
// queued round of the start talk (start-job.ts; its project has no running loop yet), a queued reading of a project that
// is being set up (read-job.ts), its queued example screens (looks-job.ts), a waiting review, the lead of a loop
// whose time has come (lead-job.ts), the oldest task in triage for the product manager (triage.ts; for a paused loop, only
// its ideas), the oldest task that used
// up its tries to be split (split.ts), and the best ready task that overlaps nothing running, which becomes a new attempt
// and its build job. When none of these can start, the product manager of a loop whose queue runs low plans the next tasks from
// the goals (goals-job.ts). After that, an auditor, tester or designer whose time has come looks around (look-job.ts). Last of
// all, a failed try gets its plain words (plain-job.ts).
// A checking loop's people look when that loop's own rule says, also while the Build loop is paused. One who has been due for
// too long (LOOK_OVERDUE_MS) goes before a new build, so that a busy Build loop cannot keep them waiting for ever.
// Builds, reviews, the lead, triage, splits, that planning, that looking and those words wait while their provider's limit
// lasts, and a task rests after a failure of the machine (hold.ts), as does the step of a built change (tests,
// review or merge) that did not finish.
// A machine that says it cannot keep the AI inside the project folder is handed no build and no tests (waiting_sandbox).
// A project can have several loops (shared/loop-work.ts). A ready task is taken for the one loop its kind names, and that
// loop's engineers, gradual start and pace decide; the machine's slots and the overlap with running work are shared by all.
// The project's own jobs (lead, triage, split, the tests of the main line, releases) are made once per project, under the
// limits of the Build loop, or of the maintenance loop when only that runs.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { KEPT_STEPS, queuedPhase } from '../../shared/flow.ts';
import type { PhaseSpec } from '../../shared/flow.ts';
import { loopFor, projectLoop } from '../../shared/loop-work.ts';
import { decidePace } from '../../shared/pace.ts';
import { PACE_MODES, decidePaceMode } from '../../shared/pace-modes.ts';
import type { PaceMode } from '../../shared/pace-modes.ts';
import { pickNext } from '../../shared/pick.ts';
import { RAMP_STEP_MIN, rampEngineers } from '../../shared/ramp.ts';
import { shownPath } from '../../shared/shown-path.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { limitsFor } from '../../shared/usage-limits.ts';
import { words } from '../../shared/words.ts';
import type { PickTask, Priority } from '../../shared/pick.ts';
import type { ClaimRequest, ClaimedJob, JobPayload, ProviderConnection, ReviewPayload, Tier } from '../../shared/runner-api.ts';
import { PLAN_WAITS, applyEvent, ensureWaiting, eventRow, getTask, inTransaction, setPhase } from './apply.ts';
import type { TaskRow } from './apply.ts';
import { chooseAssignee } from './assign.ts';
import type { Assignee } from './assign.ts';
import { takeBisect } from './bisect-job.ts';
import { busyEngineers } from './busy.ts';
import { endLostBatches, takeBatch } from './batch-job.ts';
import { takeDeploy } from './deploy-job.ts';
import { depsWait } from './open-deps.ts';
import { neededWhileRed } from './red-line.ts';
import { finishDueLoops } from './finish-by.ts';
import { goalsDue, startGoalsJob } from './goals-job.ts';
import type { EngineContext, Outbox } from './context.ts';
import { personProvider, providerHold, providerHolds, providerOfWork, showsHold as showsLimitHold, stepRetryHold, taskHold } from './hold.ts';
import type { Hold, ProviderHold, WorkProvider } from './hold.ts';
import { getJob, leaseJob, leasedCount } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { providerKey } from './keys.ts';
import { leadDue, startLeadJob } from './lead-job.ts';
import { dueLookers, openCheckLooks, openLookJobs, startLookJob } from './look-job.ts';
import type { Looker } from './look-job.ts';
import { editsKey, sandboxOf } from './machines.ts';
import { startPlainJob } from './plain-job.ts';
import { builtBySql, hasWorkLoop, loopsOf, projectLoopOf, runningProjects } from './project-loops.ts';
import type { EngineLoop } from './project-loops.ts';
import { reviewRoleNow } from './payload.ts';
import { nextSplitTask, openSplitJobs, splitHold, splitWaiting, splitWaitingTasks, startSplitJob } from './split.ts';
import { PAUSED_SHAPINGS_MAX, nextTriageTask, openTriageJobs, pausedShapings, personOfTemplate, pmPerson, shapesWhilePaused, startTriageJob } from './triage.ts';
import { queuedChecks, refreshTestWaits } from './queue.ts';
import { queuedLooks } from './looks-job.ts';
import { queuedMock } from './mock-job.ts';
import { queuedPromises } from './promises-job.ts';
import { READ_JOBS } from './read-job.ts';
import { START_JOBS, START_SETTING_UP, moveStartJob } from './start-job.ts';
import { storedList } from './stored-list.ts';
import { systemEvent } from './system-event.ts';
import { usageLimitWait, usageLimits } from './usage-limits.ts';

interface MachineRow { id: string; engineer_slots: number; test_slots: number }
type ReadyRow = TaskRow & { goal_rank: number | null; severity: string | null; files: string };

interface HandedProvider { id: string; kind: string; base_url: string | null }

/**
 * The AI provider a build, review, triage, split, lead, goals, look-around, start, read, looks, mock, promises or plain-words job is run with: the provider
 * of the person the job is for, when it is the kind the job names. A review, triage, split, lead, goals or look-around job names
 * that person in its payload; a start, read, looks, mock, promises or plain-words job names the provider itself; a build, and a review queued before
 * reviews named one, is for the task's assigned person. Other jobs, and a job whose provider is not known, give undefined.
 */
function providerOfJob(db: DatabaseSync, job: JobRow, payload: JobPayload): HandedProvider | undefined {
  if (payload.kind === 'checks' || payload.kind === 'merge' || payload.kind === 'batch' || payload.kind === 'bisect' || payload.kind === 'deploy' || !payload.role.provider_kind) return undefined;
  const sql = `SELECT v.id, v.kind, v.base_url FROM people p JOIN providers v ON v.id = p.provider_id`;
  const provider = (payload.kind === 'role' && (payload.role_name === 'start' || payload.role_name === 'read' || payload.role_name === 'looks' || payload.role_name === 'mock' || payload.role_name === 'promises' || payload.role_name === 'plain')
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
function latestSample(db: DatabaseSync, work: WorkProvider, window: 'week' | 'five_hour'): { provider_id: string; used_pct: number; resets_at: number } | undefined {
  const row = work.id !== null
    ? db.prepare(`SELECT s.provider_id, s.used_pct, s.resets_at FROM limit_samples s
        WHERE s.provider_id=? AND s."window"=? AND s.provider_id NOT LIKE 'sample-%' ORDER BY s.at DESC, s.rowid DESC LIMIT 1`).get(work.id, window)
    : work.kind !== null
    ? db.prepare(`SELECT s.provider_id, s.used_pct, s.resets_at FROM limit_samples s JOIN providers p ON p.id = s.provider_id
        WHERE p.kind=? AND s."window"=? AND p.id NOT LIKE 'sample-%' ORDER BY s.at DESC, s.rowid DESC LIMIT 1`).get(work.kind, window)
    : db.prepare(`SELECT s.provider_id, s.used_pct, s.resets_at FROM limit_samples s WHERE s."window"=? AND s.resets_at IS NOT NULL AND s.provider_id NOT LIKE 'sample-%'
        AND s.rowid = (SELECT x.rowid FROM limit_samples x WHERE x.provider_id = s.provider_id AND x."window"=? ORDER BY x.at DESC, x.rowid DESC LIMIT 1)
        ORDER BY s.used_pct DESC LIMIT 1`).get(window, window);
  const r = row as { provider_id: string; used_pct: number; resets_at: number | null } | undefined;
  return r && r.resets_at !== null ? { provider_id: r.provider_id, used_pct: r.used_pct, resets_at: r.resets_at } : undefined;
}

/** The percent of the plan's week at which a weekly line ends: the owner's own weekly limit for the provider, else all of it. */
const weekLineEnd = (db: DatabaseSync, providerId: string): number => Math.min(100, limitsFor(usageLimits(db), providerId).week_pct ?? 100);

const isPaceMode = (goal: string): goal is PaceMode => (PACE_MODES as readonly string[]).includes(goal);

/**
 * Must new work for this provider wait for the loop's pace line, or for a weekly or daily limit of the owner's own
 * (usage-limits.ts)? Of the two waits the longer one is given. The owner's limit holds every loop, also at full speed, and
 * is asked first: it needs no loop row. It wins when both end at the same moment, so at or over a weekly limit, where the
 * line that ends there holds until the reset too, the wait names the limit and not the pace.
 *
 * The owner's weekly percent limit also moves the weekly line: it ends at that limit instead of at 100, so that work is
 * spread up to it. The day limit and the dollar limits move no line.
 */
export function paceHold(ctx: Pick<EngineContext, 'db' | 'now'>, loopId: string, work: WorkProvider): Hold | undefined {
  return longer(ownLimitHold(ctx, work), loopHold(ctx, loopId, work));
}

function ownLimitHold({ db, now }: Pick<EngineContext, 'db' | 'now'>, work: WorkProvider): Hold | undefined {
  const at = now();
  const wait = usageLimitWait(db, work, at);
  if (!wait) return undefined;
  const { window, unit, used, limit, until } = wait;
  return { until, phase: { phase: 'waiting_start', cause: { code: 'waiting_own_limit', params: { window, unit, used: Math.round(used * 100) / 100, limit, next: localTime(until, at) } } } };
}

/**
 * Must new build or review work for this provider wait for the loop's pace line? A 'fast' or 'steady' loop follows the weekly
 * share (shared/pace.ts); a loop on one of the four pace modes follows its own line (shared/pace-modes.ts): the 5-hour window
 * for Steady and Leave room for me, the week for Make the week last. No figure, no reset time or a window that has ended
 * holds nothing. A loop that waits for the plan's own reset is shown as a usage limit.
 *
 * A weekly line ('steady' and Make the week last) ends at the owner's weekly limit: a loop's share, and what is kept for
 * another loop, are taken of that lower line.
 *
 * Every loop's line is measured against the provider's total use, so two loops never add up to more than the larger share.
 * So that Build cannot use up what another loop needs, the Build loop's line is lowered by the largest `reserve_pct` of the
 * project's other running loops. A wait that only the lowered line makes says that the rest is kept.
 */
function loopHold(ctx: Pick<EngineContext, 'db' | 'now'>, loopId: string, work: WorkProvider): Hold | undefined {
  const { db } = ctx;
  const loop = db.prepare('SELECT project_id, job, goal, week_share FROM loops WHERE id=?').get(loopId) as PacedLoop | undefined;
  if (!loop) return undefined;
  const kept = loop.job !== 'build' ? undefined : db.prepare(`SELECT reserve_pct, job FROM loops WHERE project_id=? AND id<>? AND state='running' AND reserve_pct>0
    ORDER BY reserve_pct DESC, job='maintain' DESC LIMIT 1`).get(loop.project_id, loopId) as { reserve_pct: number; job: string } | undefined;
  const hold = lineHold(ctx, loop, work, 100 - (kept?.reserve_pct ?? 0));
  if (!hold || !kept || hold.phase.cause?.code !== 'waiting_pace' || lineHold(ctx, loop, work, 100)) return hold;
  const { next } = hold.phase.cause.params ?? {};
  return { until: hold.until, phase: { phase: 'waiting_start', cause: { code: 'waiting_reserve', params: { reserve: kept.reserve_pct, job: kept.job, next } } } };
}

interface PacedLoop { project_id: string; job: string; goal: string; week_share: number }

/** The wait of one loop's line when `linePct` percent of it is the loop's to use. 'fast' and 'full' have no line to lower. */
function lineHold(ctx: Pick<EngineContext, 'db' | 'now'>, loop: PacedLoop, work: WorkProvider, linePct: number): Hold | undefined {
  const { db } = ctx;
  const now = ctx.now();
  if (isPaceMode(loop.goal)) return modeHold(db, now, loop.goal, work, linePct);
  const sample = latestSample(db, work, 'week');
  if (!sample || now >= sample.resets_at) return undefined;
  const weekSharePct = loop.week_share * linePct / 100 * (weekLineEnd(db, sample.provider_id) / 100);
  const d = decidePace({ goal: loop.goal as 'fast' | 'steady', weekSharePct, now, week: { startsAt: sample.resets_at - WEEK_MS, resetsAt: sample.resets_at }, usedPct: sample.used_pct });
  if (d.run || !d.cause) return undefined;
  // No time to name (a share of nothing): the sample itself stops holding when its week ends.
  const until = d.until ?? sample.resets_at;
  if (d.cause.code === 'waiting_limit') return { until, phase: { phase: 'waiting_limit', cause: { code: 'waiting_limit', params: { window: 'week', until: localTime(until, now) } } } };
  const { used, share, next } = d.cause.params;
  return { until, phase: { phase: 'waiting_start', cause: { code: 'waiting_pace', params: { used, share, next: next === undefined ? undefined : localTime(next, now) } } } };
}

/** The hold of a loop on one of the four pace modes. Provider limit holds are `holds`' business, so no limitHitUntil is passed. */
function modeHold(db: DatabaseSync, now: number, mode: PaceMode, work: WorkProvider, linePct: number): Hold | undefined {
  const w = latestSample(db, work, 'week');
  const f = latestSample(db, work, 'five_hour');
  // Only Make the week last has a weekly line. The other modes pace the 5-hour window, or nothing.
  const end = mode === 'week' && w ? weekLineEnd(db, w.provider_id) : 100;
  const d = decidePaceMode({
    mode, now, linePct: linePct * (end / 100),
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

/**
 * The wait of the builds and tests of a machine that says it cannot keep the AI inside the project folder: it would refuse
 * them, so none is handed to it. Undefined for any other report, and when nothing is known. It is in the phase the work
 * waits in: to start, or for its tests.
 */
function sandboxWait(db: DatabaseSync, machineId: string, phase: 'waiting_start' | 'waiting_tests'): PhaseSpec | undefined {
  const report = sandboxOf(db, machineId);
  if (report?.state !== 'refuses') return undefined;
  const { name } = db.prepare('SELECT name FROM machines WHERE id=?').get(machineId) as { name: string };
  return { phase, cause: { code: 'waiting_sandbox', params: { machine: name, machineName: name, why: report.tech } } };
}

/** Does the task still show a hold, a pace wait or a reader wait included? Asked once the hold is over, so that a wait never names a time that has passed. */
const showsHold = (db: DatabaseSync, taskId: string): boolean =>
  showsLimitHold(db, taskId) || db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code IN ('waiting_pace','waiting_own_limit','waiting_reader','waiting_red','waiting_reserve','waiting_build_loop','waiting_sandbox')").get(taskId) !== undefined;

/** Does the task still say its computer stopped answering? A review queued again after a lost lease does, until that computer asks for work. */
const showsAsleep = (db: DatabaseSync, taskId: string): boolean => db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code='asleep'").get(taskId) !== undefined;

/** Does the task still say its computer cannot keep the AI inside the project folder? Its queued tests do, until the report changes. */
const showsRefusal = (db: DatabaseSync, taskId: string): boolean => db.prepare("SELECT 1 FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code='waiting_sandbox'").get(taskId) !== undefined;

/** Of two holds, the one that lasts longer. */
const longer = (a: Hold | undefined, b: Hold | undefined): Hold | undefined => (a && b ? (b.until > a.until ? b : a) : a ?? b);

/**
 * Takes the next queued tests or merge job for the machine, in the order of leaseNext, skipping (and losing) any that no
 * longer fit their task. One that rests after a run that did not finish (hold.ts) stays queued and holds back no other.
 * A machine that cannot keep the AI inside the project folder is handed no tests: they all stay queued.
 */
function takeQueued(ctx: EngineContext, ob: Outbox, machineId: string, kind: 'checks' | 'merge'): JobRow | null {
  const { db } = ctx;
  if (kind === 'checks' && sandboxOf(db, machineId)?.state === 'refuses') return null;
  const queued = db.prepare("SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND kind=? ORDER BY priority DESC, created_at ASC, id ASC").all(machineId, kind) as unknown as JobRow[];
  for (const job of queued) {
    if (job.attempt_id && stepRetryHold(db, job.attempt_id, ctx.now(), kind === 'checks' ? 'tests' : 'merge')) continue;
    leaseJob(db, job.id, ctx.now(), ctx.leaseMs);
    if (job.task_id) {
      if (kind === 'checks') {
        // The test run starts now. A job whose task is no longer waiting for it is stale: hand it back as lost.
        if (!applyEvent(ctx, ob, job.task_id, { type: 'checks_started' }, job.attempt_id)) {
          db.prepare("UPDATE jobs SET state='lost', ended_at=?, lease_until=NULL WHERE id=?").run(ctx.now(), job.id);
          continue;
        }
      } else {
        const task = getTask(db, job.task_id);
        if (task?.stage === 'merging') setPhase(db, task, { phase: 'merging' }, ctx.now(), job.attempt_id);
      }
    }
    return getJob(db, job.id)!;
  }
  return null;
}

/**
 * What the tasks whose tests or merge are queued for this machine say: one that rests says until when its step runs again,
 * and once the rest is over, or its computer is back, it waits like any other, so that no wait names a time that has passed.
 * While the computer cannot keep the AI inside the project folder, its tests say that, resting or not; once it can, they are
 * in line again.
 */
function showKeptSteps(ctx: EngineContext, machineId: string): void {
  const { db } = ctx;
  const now = ctx.now();
  let inLineAgain = false;
  const refused = sandboxWait(db, machineId, 'waiting_tests');
  for (const job of db.prepare("SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND kind IN ('checks','merge')").all(machineId) as unknown as JobRow[]) {
    const stage = job.kind === 'checks' ? 'tests' : 'merging';
    const task = job.task_id ? getTask(db, job.task_id) : undefined;
    if (!task || task.stage !== stage || !job.attempt_id) continue;
    if (refused && stage === 'tests') {
      setPhase(db, task, refused, now, job.attempt_id);
      continue;
    }
    const hold = stepRetryHold(db, job.attempt_id, now, KEPT_STEPS[stage].step);
    if (hold) setPhase(db, task, hold.phase, now, job.attempt_id);
    else if (showsLimitHold(db, task.id) || showsAsleep(db, task.id) || showsRefusal(db, task.id)) {
      setPhase(db, task, queuedPhase(stage), now, job.attempt_id);
      inLineAgain ||= stage === 'tests';
    }
  }
  if (inLineAgain) refreshTestWaits(db, machineId, now);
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

/** The oldest queued example screens for this machine (looks-job.ts), on the terms of a reading: they never move. */
function takeLooks(ctx: EngineContext, ob: Outbox, machineId: string): JobRow | null {
  const id = queuedLooks(ctx.db, machineId);
  return id ? handOut(ctx, ob, id) : null;
}

/** The oldest queued mock for this machine (mock-job.ts), on the terms of example screens. */
function takeMock(ctx: EngineContext, ob: Outbox, machineId: string): JobRow | null {
  const id = queuedMock(ctx.db, machineId);
  return id ? handOut(ctx, ob, id) : null;
}

/** The oldest queued writing of the promises for this machine (promises-job.ts), on the terms of example screens. */
function takePromises(ctx: EngineContext, ob: Outbox, machineId: string): JobRow | null {
  const id = queuedPromises(ctx.db, machineId);
  return id ? handOut(ctx, ob, id) : null;
}

/** Leases a queued job of a project that is being set up, and tells the screens that wait for it. */
function handOut(ctx: EngineContext, ob: Outbox, jobId: string): JobRow {
  leaseJob(ctx.db, jobId, ctx.now(), ctx.leaseMs);
  ob.add('loops');
  return getJob(ctx.db, jobId)!;
}

/**
 * Puts who reviews as it is now into a queued review's payload, without storing it; true when it did. A review queued
 * before reviews named a person is left as it is.
 */
function reviewerNow(db: DatabaseSync, job: JobRow, payload: ReviewPayload): boolean {
  if (payload.person_id === undefined || !job.task_id || !job.attempt_id) return false;
  const current = reviewRoleNow(db, job.task_id, job.attempt_id);
  if (!current) return false;
  delete payload.instructions;
  Object.assign(payload, current);
  return true;
}

/**
 * Writes who reviews as it is now into a queued review, so that moving the Reviewer to another AI provider sends that
 * provider's model to that provider.
 */
function refreshReviewer(db: DatabaseSync, job: JobRow, payload: ReviewPayload): void {
  if (reviewerNow(db, job, payload)) db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), job.id);
}

const queuedReviews = (db: DatabaseSync, machineId: string): JobRow[] =>
  db.prepare("SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND kind='review' ORDER BY priority DESC, created_at ASC, id ASC").all(machineId) as unknown as JobRow[];

/** What holds a queued review, judged for the reviewer its payload names (see reviewerNow). */
function queuedReviewHold(ctx: Pick<EngineContext, 'db' | 'now'>, job: JobRow, payload: ReviewPayload, holds: ProviderHold[]): Hold | undefined {
  const { db } = ctx;
  // Who reviews: the person the job names; a review queued before reviews named one is for the task's assigned person.
  const personId = payload.person_id !== undefined ? payload.person_id : job.task_id ? getTask(db, job.task_id)?.assignee_person_id : undefined;
  const provider = providerOfWork(db, personId, payload.role.provider_kind);
  // A review follows the line of the loop that built the change.
  const attempt = db.prepare('SELECT loop_id FROM attempts WHERE id=?').get(job.attempt_id) as { loop_id: string | null } | undefined;
  return longer(longer(providerHold(holds, provider), paceHold(ctx, attempt?.loop_id ?? job.project_id, provider)), job.attempt_id ? stepRetryHold(db, job.attempt_id, ctx.now(), 'review') : undefined);
}

/** The ids of the tasks whose queued review on this machine is held, so takes no engineer: takeReview's answer, read only. */
export function heldReviews(ctx: Pick<EngineContext, 'db' | 'now'>, machineId: string, holds: ProviderHold[]): Set<string> {
  const held = new Set<string>();
  for (const job of queuedReviews(ctx.db, machineId)) {
    const payload = JSON.parse(job.payload) as ReviewPayload;
    reviewerNow(ctx.db, job, payload);
    if (job.task_id && queuedReviewHold(ctx, job, payload, holds)) held.add(job.task_id);
  }
  return held;
}

/** Does this started task of a stopping loop wait for the AI plan? Its loop's reason says so while it does (server/routes/loops.ts). */
const heldWhileStopping = (db: DatabaseSync, taskId: string): boolean =>
  db.prepare(`SELECT 1 FROM tasks t JOIN loops l ON l.id=${builtBySql('t')} JOIN phases ph ON ph.task_id=t.id AND ph.ended_at IS NULL
    WHERE t.id=? AND l.state='stopping' AND ph.cause_code IN ${PLAN_WAITS}`).get(taskId) !== undefined;

/**
 * Takes the next queued review whose provider is not held (by a usage limit or by the pace) and that does not rest after a
 * run that did not finish, in the order of leaseNext. The others stay queued, and their tasks say why they wait. The tasks
 * whose review is held are added to `held`: they take no engineer. Each is judged, and handed out, for the Reviewer as they
 * are now. With `free` false no engineer can start: nothing is taken, and the reviews still say why they wait.
 */
function takeReview(ctx: EngineContext, ob: Outbox, machineId: string, holds: ProviderHold[], held: Set<string>, free = true): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  let taken: JobRow | null = null;
  for (const job of queuedReviews(db, machineId)) {
    const payload = JSON.parse(job.payload) as ReviewPayload;
    const task = job.task_id ? getTask(db, job.task_id) : undefined;
    refreshReviewer(db, job, payload);
    const hold = queuedReviewHold(ctx, job, payload, holds);
    const show = (spec: PhaseSpec) => {
      if (task?.stage !== 'review') return;
      const held = heldWhileStopping(db, task.id);
      setPhase(db, task, spec, now, job.attempt_id);
      // Begun or ended, either changes what a stopping loop says, so open Loops screens are told.
      if (heldWhileStopping(db, task.id) !== held) ob.add('loops');
    };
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
function recordRamp(ctx: EngineContext, loop: EngineLoop, machine: MachineRow, ramp: ReturnType<typeof loopRamp>): void {
  const { db } = ctx;
  const projectId = loop.project_id;
  const cap = Math.min(loop.engineers_max, machine.engineer_slots);
  const shown = Math.min(ramp.allowed, cap);
  if (fullByRule(loop) || shown < 2) return;
  // The line of a loop other than the Build loop names it, so that two loops started together each write their own.
  if (db.prepare("SELECT 1 FROM events WHERE project_id=?1 AND kind='ramp' AND json_extract(data, '$.started') = ?2 AND json_extract(data, '$.allowed') = ?3 AND coalesce(json_extract(data, '$.loop'), ?1) = ?4")
    .get(projectId, loop.started_at, shown, loop.id)) return;
  const text = shown < cap ? words('ramp_step', { allowed: shown, max: cap })
    : cap < loop.engineers_max ? words('ramp_full_slots', { allowed: cap, max: loop.engineers_max })
    : words('ramp_full', { max: loop.engineers_max });
  systemEvent(db, { at: ctx.now(), projectId, taskId: null, kind: 'ramp', text, data: { started: loop.started_at, allowed: shown, ...(loop.id !== projectId ? { loop: loop.id } : {}) } });
}

/**
 * How many engineers a loop may have at work now: its own count, the machine's slots and, for a loop that has just started, the
 * ramp (shared/ramp.ts: one more every few minutes). A loop with no stored start (started before schema 8), and the goals
 * 'full' and 'fast', keep their whole count. Builds, triage, splits, the lead, the goals planning and the looking around all measure against this one limit.
 */
const engineerLimit = (ctx: EngineContext, loop: RampLoop, machine: MachineRow): number =>
  Math.min(loop.engineers_max, machine.engineer_slots, loopRamp(ctx, loop).allowed);

type OwnJob = 'triage' | 'split' | 'lead' | 'goals' | 'look';

/** The engineers of one loop in use. A checking loop's look-around takes a slot of the machine, but no engineer of another loop. */
function loopBusy(db: DatabaseSync, loop: EngineLoop, held: Set<string>, leaving?: OwnJob): number {
  const busy = busyEngineers(db, loop.project_id, held, leaving, loop.id);
  // The open look jobs are part of that count only for the loop the project's own jobs run under.
  const counted = leaving !== 'look' && loop.id === (projectLoopOf(db, loop.project_id)?.id ?? loop.project_id);
  return counted ? busy - openCheckLooks(db, loop.project_id) : busy;
}

/**
 * May no job of the project's own start under this loop's limits: its engineers are all busy, or all the project's loops
 * together use every slot of the machine.
 */
const noEngineer = (ctx: EngineContext, loop: EngineLoop, machine: MachineRow, held: Set<string>, leaving: OwnJob): boolean =>
  loopBusy(ctx.db, loop, held, leaving) >= engineerLimit(ctx, loop, machine)
  || busyEngineers(ctx.db, loop.project_id, held, leaving) >= machine.engineer_slots;

/**
 * Gives the lead of a project with a running loop on this machine its job when it is due (lead-job.ts), as a job that takes an engineer slot.
 * Not while the project's engineers are all busy, or while the lead's provider is held by a usage limit or by the pace (the
 * holds that stop a build stop this too). The lead has no task, so no task shows a wait for it.
 */
function takeLead(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  for (const loop of runningProjects(db, machine.id)) {
    if (!leadDue(db, loop.project_id, ctx.now())) continue;
    const lead = personOfTemplate(db, loop.project_id, 'lead');
    const provider = providerOfWork(db, lead.id, lead.role.provider_kind);
    if (providerHold(holds, provider) || paceHold(ctx, loop.id, provider)) continue;
    if (noEngineer(ctx, loop, machine, held, 'lead')) continue;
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
 * when no project with a running loop on this machine has a task to shape. Only its ideas: nothing else in its triage is
 * taken. The gradual start belongs to a running loop, so it is not asked here.
 */
function takeTriage(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  const take = (loop: EngineLoop, paused: boolean): JobRow | null => {
    if (openTriageJobs(db, loop.project_id) > 0) return null;
    const pm = pmPerson(db, loop.project_id);
    const provider = providerOfWork(db, pm.id, pm.role.provider_kind);
    if (providerHold(holds, provider) || paceHold(ctx, loop.id, provider)) return null;
    const busy = paused ? busyEngineers(db, loop.project_id, held, 'triage') : 0;
    const full = paused
      ? busy - openCheckLooks(db, loop.project_id) >= loop.engineers_max || busy >= machine.engineer_slots
      : noEngineer(ctx, loop, machine, held, 'triage');
    if (full) return null;
    const task = nextTriageTask(db, loop.project_id, ctx.now(), paused);
    return task ? startTriageJob(ctx, ob, task, machine.id, paused) : null;
  };
  const running = runningProjects(db, machine.id);
  for (const loop of running) {
    const job = take(loop, false);
    if (job) return job;
  }
  // Running loops come first.
  if (running.some((l) => nextTriageTask(db, l.project_id, ctx.now()))) return null;
  const paused = db.prepare(`SELECT p.id FROM projects p WHERE p.machine_id=? AND NOT ${hasWorkLoop('p.id')} ORDER BY p.key`).all(machine.id) as { id: string }[];
  for (const { id } of paused) {
    // Its limits are those of the Build loop, or of the maintenance loop when it has no other.
    const loop = loopsOf(db, id).filter((l) => l.job !== 'check').sort((a, b) => Number(b.job === 'build') - Number(a.job === 'build'))[0];
    if (!loop || !shapesWhilePaused(db, id) || pausedShapings(db, id, ctx.now()) >= PAUSED_SHAPINGS_MAX) continue;
    const job = take(loop, true);
    if (job) return job;
  }
  return null;
}

/**
 * Writes on each task of the project that waits for a split what holds it: the longer of the hold of the product manager's
 * provider (`hold`) and the task's own rest after a failure of the machine. With neither, a task that still shows a limit, a
 * pace wait or a rest waits for its split again, so that no wait names a time that has passed. A pace wait speaks of the
 * split, not of a next task. Nothing is written when the text is the same.
 */
function showSplitWaits(ctx: EngineContext, ob: Outbox, projectId: string, hold: Hold | undefined): void {
  const { db } = ctx;
  const now = ctx.now();
  for (const task of splitWaitingTasks(db, projectId)) {
    const held = longer(hold, splitHold(db, task, now))?.phase;
    const spec = !held ? splitWaiting(task.attempts_count)
      : { ...held, cause: held.cause && { ...held.cause, params: { ...held.cause.params, split: true } } };
    if (setPhase(db, task, spec, now)) ob.add('tasks', (db.prepare('SELECT key FROM projects WHERE id=?').get(projectId) as { key: string }).key);
  }
}

/**
 * Gives the oldest task that used up its tries to the product manager to be split, as a job that takes an engineer slot. The
 * rules are triage's: a project with a running loop on this machine, not while the project has a split job open, while its engineers are all
 * busy, or while the product manager's provider is held by a usage limit or by the pace. The waiting tasks of every such
 * project say what holds them, also when no job can be given. With `free` false no engineer can start: no job is made, and
 * the waiting tasks still say what holds them.
 */
function takeSplit(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>, free = true): JobRow | null {
  const { db } = ctx;
  let job: JobRow | null = null;
  for (const loop of runningProjects(db, machine.id)) {
    const pm = pmPerson(db, loop.project_id);
    const provider = providerOfWork(db, pm.id, pm.role.provider_kind);
    const hold = longer(providerHold(holds, provider), paceHold(ctx, loop.id, provider));
    // Before anything that passes the project over, so that no old text is left standing.
    showSplitWaits(ctx, ob, loop.project_id, hold);
    if (!free || job || hold || openSplitJobs(db, loop.project_id) > 0 || noEngineer(ctx, loop, machine, held, 'split')) continue;
    const task = nextSplitTask(db, loop.project_id, ctx.now());
    if (task) job = startSplitJob(ctx, ob, task, machine.id);
  }
  return job;
}

/**
 * The engineer a loop gives a task to: the one the rules of "Who gets what" pick from its people (or the owner's choice),
 * else the task's own person when that is one of them.
 */
function engineerFor(db: DatabaseSync, task: ReadyRow, loopId: string) {
  const chosen = chooseAssignee(db, task, loopId);
  const own = !chosen && task.assignee_person_id
    ? db.prepare('SELECT id, name, model_tier FROM people WHERE id=? AND coalesce(loop_id, project_id)=?').get(task.assignee_person_id, loopId) as Assignee | undefined : undefined;
  return { chosen, person: chosen?.person ?? own };
}

/**
 * Writes in a starting task's history that it goes on without the earlier tasks that were dropped: once for the same dropped
 * tasks, not again at each new attempt.
 */
function recordDroppedDeps(ctx: EngineContext, task: TaskRow): void {
  const { db } = ctx;
  const dropped = db.prepare("SELECT x.id, x.title FROM task_deps d JOIN tasks x ON x.id = d.dep_id WHERE d.task_id=? AND x.stage='dropped' ORDER BY x.id").all(task.id) as { id: string; title: string }[];
  if (!dropped.length) return;
  const ids = dropped.map((d) => d.id);
  if (db.prepare("SELECT 1 FROM events WHERE task_id=? AND text_code='deps_dropped' AND json_extract(data, '$.dropped') = json(?)").get(task.id, JSON.stringify(ids))) return;
  const text = words('deps_dropped', { deps: ids.join(', '), count: ids.length, title: dropped[0]!.title });
  systemEvent(db, { at: ctx.now(), projectId: task.project_id, taskId: task.id, kind: 'moved', text, data: { dropped: ids } });
}

/**
 * Starts a new attempt for the best ready task this machine may take, or says nothing can start. `leased` is the number of
 * engineer jobs already leased to the machine when that alone fills its stored slots (the owner may have lowered them below the
 * work running), or all of them when the runner reports none free: then nothing starts, but each ready task is marked just as it is when its project's engineers are all busy.
 */
function startAttempt(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>, leased?: number): JobRow | null {
  const { db } = ctx;
  for (const { project_id: projectId } of runningProjects(db, machine.id)) {
    const loops = loopsOf(db, projectId);
    const all = db.prepare(`SELECT t.*, g.rank AS goal_rank FROM tasks t LEFT JOIN goals g ON g.id = t.goal_id
      WHERE t.project_id=? AND t.stage='ready' AND t.assignee_owner=0`).all(projectId) as ReadyRow[];
    // While the main line is red, a project in development or maintained starts only Critical and repair tasks, and what
    // those wait for (red-line.ts).
    const proj = db.prepare('SELECT name, stage, red_since FROM projects WHERE id=?').get(projectId) as { name: string; stage: string; red_since: number | null };
    const redHeld = proj.red_since !== null && proj.stage !== 'prototype';
    const needed = redHeld ? neededWhileRed(db, projectId) : new Set<string>();
    const refused = sandboxWait(db, machine.id, 'waiting_start');
    // Held tasks are set aside first, so no other wait is written over theirs.
    const ready: ReadyRow[] = [];
    /** The id of the loop that takes each ready task. */
    const loopOf = new Map<string, string>();
    for (const t of all) {
      const loop = loopFor(t.kind, loops);
      // Only a new feature while the Build loop does not run has nobody to build it here.
      if (!loop) {
        setPhase(db, t, { phase: 'waiting_start', cause: { code: 'waiting_build_loop', params: {} } }, ctx.now());
        continue;
      }
      // No time ends this, so it goes before the red main line and every hold.
      if (refused) {
        setPhase(db, t, refused, ctx.now());
        continue;
      }
      if (redHeld && t.priority !== 'critical' && t.kind !== 'repair' && !needed.has(t.id)) {
        const started = setPhase(db, t, { phase: 'waiting_red', cause: { code: 'waiting_red', params: { project: proj.name, since: localTime(proj.red_since!, ctx.now()) } } }, ctx.now());
        // The wait really began now (not a repeat claim): its own history shows it, as it shows its end.
        if (started) eventRow(db, { at: ctx.now(), projectId: t.project_id, taskId: t.id, actorKind: 'system', actorId: null, kind: 'red', text: { code: 'red_wait_started', params: { project: proj.name } }, data: { red_since: proj.red_since } });
        continue;
      }
      // The hold is judged for the person who will really build it (a read only). Else a task sent to a held provider would
      // start a build that must fail.
      const personId = engineerFor(db, t, loop.id).person?.id ?? null;
      const hold = longer(taskHold(db, { id: t.id, assignee_person_id: personId }, holds, ctx.now()), paceHold(ctx, loop.id, personProvider(db, personId)));
      const reader = hold ? undefined : readerHold(db, machine.id, personId);
      if (hold) setPhase(db, t, hold.phase, ctx.now());
      else if (reader) setPhase(db, t, reader, ctx.now());
      else { ready.push(t); loopOf.set(t.id, loop.id); }
    }
    // Each loop has its own engineers, and all of them together have the machine's slots. A review held by a limit or by the
    // pace takes no engineer; one that is running, or queued only for a free slot, does. So does a triage, split, lead, goals
    // or look-around run.
    const total = Math.max(busyEngineers(db, projectId, held), leased ?? 0);
    const open: ReadyRow[] = [];
    for (const loop of loops) {
      if (loop.job === 'check' || loop.state !== 'running') continue;
      // The gradual start is worked out before the loop is skipped for having nothing ready, so its steps reach the history even then.
      const ramp = loopRamp(ctx, loop);
      recordRamp(ctx, loop, machine, ramp);
      const mine = ready.filter((t) => loopOf.get(t.id) === loop.id);
      if (!mine.length) continue;
      const building = Math.max(loopBusy(db, loop, held), leased ?? 0);
      const max = Math.min(loop.engineers_max, machine.engineer_slots);
      // Never "3 of 1 busy": slots lowered below the work running show as all busy.
      const full = building >= max ? { busy: Math.min(building, max), max }
        : total >= machine.engineer_slots ? { busy: machine.engineer_slots, max: machine.engineer_slots } : null;
      if (full) {
        for (const t of mine) setPhase(db, t, { phase: 'waiting_slot', cause: { code: 'waiting_slot', params: full } }, ctx.now());
        continue;
      }
      // A loop that has just started adds engineers one at a time (shared/ramp.ts). A loop with no stored start (started
      // before schema 8), and the goals 'full' and 'fast', keep their whole count.
      if (building >= ramp.allowed && ramp.allowed < max) {
        for (const t of mine) setPhase(db, t, { phase: 'waiting_slot', cause: { code: 'ramp_growing', params: { allowed: ramp.allowed, max, step: RAMP_STEP_MIN, next: timeOfDay(ramp.nextAt!) } } }, ctx.now());
        continue;
      }
      // A task waits for the tasks it depends on to be merged, or dropped (open-deps.ts).
      for (const t of mine) {
        const cause = depsWait(db, t.id);
        if (cause) setPhase(db, t, { phase: 'waiting_deps', cause }, ctx.now());
        else open.push(t);
      }
    }
    if (!open.length) continue;
    // A finished change held for the owner's OK still counts as running work: its merge is coming, so a task on the same files must
    // not start now. A task held for any other reason (stopped, too big, a question) does not count. Every loop's work counts.
    const running = (db.prepare(`SELECT t.*, NULL AS goal_rank FROM tasks t WHERE t.project_id=? AND (t.stage IN ('building','tests','review','merging')
      OR (t.stage='held' AND EXISTS (SELECT 1 FROM phases ph WHERE ph.task_id=t.id AND ph.ended_at IS NULL AND ph.cause_code='held_for_ok')))`).all(projectId) as ReadyRow[]).map((t) => toPick(db, t));
    const { task, skipped } = pickNext(open.map((t) => toPick(db, t)), running);
    for (const s of skipped) {
      const row = open.find((t) => t.id === s.task.id)!;
      setPhase(db, row, { phase: 'waiting_overlap', cause: { code: 'waiting_overlap', params: { other: s.other.id, otherTitle: s.other.title, files: s.on === undefined ? undefined : shownPath(s.on) } } }, ctx.now());
    }
    if (!task) continue;
    // A task whose hold is over, but whose turn it is not yet, waits for its turn like any other.
    for (const t of open) {
      if (t.id !== task.id && !skipped.some((s) => s.task.id === t.id) && showsHold(db, t.id)) setPhase(db, t, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, ctx.now());
    }
    const row = open.find((t) => t.id === task.id)!;
    const loopId = loopOf.get(row.id)!;
    ensureWaiting(db, row);
    // The rules of "Who gets what" pick the person from the loop's people, the tier they ask for and the reason. With nobody
    // to give the task to, it keeps whoever it has, unless that is a person of another loop. The rule's tier is not written to
    // the task, so the next attempt is judged again.
    const { chosen, person } = engineerFor(db, row, loopId);
    if (!person && row.assignee_person_id) {
      db.prepare('UPDATE tasks SET assignee_person_id=NULL, assign_reason_code=NULL, assign_reason_tech=NULL, assign_reason_plain=NULL, assign_reason_plain_by=NULL WHERE id=?').run(row.id);
    }
    const n = ((db.prepare('SELECT max(n) AS n FROM attempts WHERE task_id=?').get(row.id) as { n: number | null }).n ?? 0) + 1;
    const attemptId = randomUUID();
    const t = applyEvent(ctx, ob, row.id, {
      type: 'claim', attemptId, n, machineId: machine.id, personId: person?.id ?? null, personName: person?.name, tier: row.model_tier ?? chosen?.ruleTier ?? person?.model_tier ?? 'standard',
      ...(chosen ? { reason: chosen.reason } : {}),
    });
    if (!t) continue;
    db.prepare('UPDATE attempts SET loop_id=? WHERE id=?').run(loopId, attemptId);
    recordDroppedDeps(ctx, row);
    const job = db.prepare("SELECT * FROM jobs WHERE attempt_id=? AND kind='build' AND state='queued'").get(attemptId) as unknown as JobRow;
    leaseJob(db, job.id, ctx.now(), ctx.leaseMs);
    db.prepare('UPDATE machines SET state=? WHERE id=?').run('running', machine.id);
    return getJob(db, job.id)!;
  }
  return null;
}

/**
 * Asks the product manager of a project whose Build loop runs on this machine for the next tasks when that is due
 * (goals-job.ts), as a job that takes an engineer slot. It comes after every other engineer job, so planning never goes before
 * work that can start now. Not while the project's engineers are all busy, or while the product manager's provider is held by
 * a usage limit or by the pace.
 */
function takeGoals(ctx: EngineContext, ob: Outbox, machine: MachineRow, holds: ProviderHold[], held: Set<string>): JobRow | null {
  const { db } = ctx;
  // Goals are new work, so planning from them needs the Build loop.
  for (const loop of runningProjects(db, machine.id).filter((l) => l.job === 'build')) {
    if (!goalsDue(db, loop.project_id, ctx.now())) continue;
    const pm = pmPerson(db, loop.project_id);
    const provider = providerOfWork(db, pm.id, pm.role.provider_kind);
    if (providerHold(holds, provider) || paceHold(ctx, loop.id, provider)) continue;
    if (noEngineer(ctx, loop, machine, held, 'goals')) continue;
    const job = startGoalsJob(ctx, ob, loop.project_id, machine.id);
    if (job) return job;
  }
  return null;
}

/**
 * What keeps a due person from looking around now: the hold of their provider (a usage limit, or else the pace of their
 * loop), and whether every slot of the machine is used. Neither is set when they can start. Reads only.
 */
export function lookBlock(
  ctx: Pick<EngineContext, 'db' | 'now'>, projectId: string, loopId: string, person: Looker,
  machine: Pick<MachineRow, 'id' | 'engineer_slots'>, holds: ProviderHold[], held: Set<string>,
): { hold?: Hold; full: boolean } {
  const { db } = ctx;
  const provider = providerOfWork(db, person.id, person.role.provider_kind);
  return {
    hold: providerHold(holds, provider) ?? paceHold(ctx, loopId, provider),
    full: busyEngineers(db, projectId, held, 'look') >= machine.engineer_slots
      || leasedCount(db, machine.id, ['build', 'review', 'role']) >= machine.engineer_slots,
  };
}

/**
 * Gives an auditor, tester or designer on this machine their look-around when their checking loop wakes them (look-job.ts),
 * as a job that takes a slot of the machine. One is open for a project at a time. A person whose provider is held by a usage
 * limit or by the pace of their loop is passed over. The checking loop runs whether or not the Build loop does. Its limits
 * are its own pace and the machine's slots: its engineer count is not asked.
 *
 * This comes after every other engineer job, so it never takes a place from building work, except with `overdueOnly`: then
 * only a person who has waited too long is taken, and the caller asks before it starts a new build.
 */
function takeLook(ctx: EngineContext, machine: MachineRow, holds: ProviderHold[], held: Set<string>, overdueOnly = false): JobRow | null {
  const { db } = ctx;
  const projects = db.prepare('SELECT id FROM projects WHERE machine_id=? ORDER BY key').all(machine.id) as { id: string }[];
  for (const { id } of projects) {
    const checks = loopsOf(db, id).filter((l) => l.job === 'check' && l.state === 'running');
    if (!checks.length || openLookJobs(db, id) > 0) continue;
    for (const person of dueLookers(db, id, ctx.now())) {
      if (overdueOnly && !person.check.overdue) continue;
      const loop = checks.find((l) => l.id === person.check.loop);
      if (!loop) continue;
      const block = lookBlock(ctx, id, loop.id, person, machine, holds, held);
      if (block.hold || block.full) continue;
      const job = startLookJob(ctx, id, person, machine.id);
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
    endLostBatches(ctx, ob);
    const engineerLeased = leasedCount(db, machineId, ['build', 'review', 'role']);
    const engineerFree = req.free_engineer_slots > 0 && engineerLeased < machine.engineer_slots;
    const testFree = req.free_test_slots > 0 && leasedCount(db, machineId, ['checks', 'batch', 'bisect', 'deploy']) < machine.test_slots;
    showKeptSteps(ctx, machineId);
    let job: JobRow | null = takeQueued(ctx, ob, machineId, 'merge');
    if (!job && testFree) {
      job = takeQueued(ctx, ob, machineId, 'checks');
      // The whole suite on the main line waits for the tests of tasks: it is offered only when no checks job is queued.
      if (!job && queuedChecks(ctx.db, machineId, ctx.now()).length === 0) job = takeBisect(ctx, ob, machine) ?? takeBatch(ctx, ob, machine) ?? takeDeploy(ctx, ob, machine);
    }
    if (!job && engineerFree) {
      const holds = providerHolds(db, machineId, ctx.now());
      const held = new Set<string>();
      job = takeStart(ctx, ob, machineId) ?? takeRead(ctx, ob, machineId) ?? takeLooks(ctx, ob, machineId) ?? takeMock(ctx, ob, machineId) ?? takePromises(ctx, ob, machineId) ?? takeReview(ctx, ob, machineId, holds, held) ?? takeLead(ctx, ob, machine, holds, held) ?? takeTriage(ctx, ob, machine, holds, held) ?? takeSplit(ctx, ob, machine, holds, held) ?? takeLook(ctx, machine, holds, held, true) ?? startAttempt(ctx, ob, machine, holds, held) ?? takeGoals(ctx, ob, machine, holds, held) ?? takeLook(ctx, machine, holds, held)
        ?? startPlainJob(ctx, machineId, (loopId, work) => !!(providerHold(holds, work) ?? paceHold(ctx, loopId, work)));
    }
    // No engineer can start: the stored slots are used up (the owner lowered them) or the runner itself reports none free. The
    // queued reviews, the tasks waiting for a split and the ready tasks still say why they wait. A runner with no free slot has every
    // one of the machine's slots busy.
    if (!job && !engineerFree) {
      const holds = providerHolds(db, machineId, ctx.now());
      const held = new Set<string>();
      takeReview(ctx, ob, machineId, holds, held, false);
      takeSplit(ctx, ob, machine, holds, held, false);
      startAttempt(ctx, ob, machine, holds, held, req.free_engineer_slots > 0 ? engineerLeased : Math.max(engineerLeased, machine.engineer_slots));
    }
    // A role job that is handed out changes who is at work on the Loop page.
    if (job?.kind === 'role') ob.add('loops');
    if (job) db.prepare("UPDATE machines SET state='running' WHERE id=?").run(machineId);
    return job ? claimed(ctx, job) : null;
  });
}
