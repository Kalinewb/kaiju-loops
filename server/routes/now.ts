// GET /api/now (docs/ARCHITECTURE.md section 6): is it working, what is stuck, what did the team do. Reads only.
// Everything worded here comes from what the engine recorded or from shared/words.ts, always in both wordings.
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import type { LoopState } from '../../shared/loops.ts';
import type { BoardCard } from '../../shared/board.ts';
import type { NowAnswer, StoppedTask } from '../../shared/now.ts';
import { testWaitNote } from '../../shared/now-status.ts';
import type { NowFigures, RedMain, TeamMove, Waiting } from '../../shared/now-status.ts';
import { compareTasks } from '../../shared/pick.ts';
import type { PickTask, Priority } from '../../shared/pick.ts';
import type { ProjectStage } from '../../shared/runner-api.ts';
import { detectStuck } from '../../shared/stuck.ts';
import { stuckAttemptsReader } from '../engine/stuck-attempts.ts';
import type { StuckLimits } from '../../shared/stuck.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import { redMainWords, suiteRunState, suiteStandingStill } from '../engine/batch.ts';
import { bisectStanding } from '../engine/bisect-job.ts';
import { localTime } from '../engine/claim.ts';
import type { EngineContext } from '../engine/context.ts';
import { WORK_JOBS, hasWorkLoop, taskLoopSql } from '../engine/project-loops.ts';
import { checkDurations, median, queuedChecks } from '../engine/queue.ts';
import { readCheckConfig } from '../engine/payload.ts';
import { standsStill } from '../engine/sample-projects.ts';
import { splitNotBegun } from '../engine/split.ts';
import { SHOWN_LOOP } from '../engine/team.ts';
import { limitWait, taskStuckLimitsReader } from '../engine/stuck-limits.ts';
import { TRIAGE_JOBS, gaveUp, shapesWhilePaused, shapingLimit } from '../engine/triage.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';
import { reasonOf, startedHeld } from './loops.ts';
// plan.ts imports from here too: both sides use the other only inside functions.
import { loopWaitNote, projectId } from './plan.ts';
import { tasksHeldByQuestion } from './questions.ts';
import type { LoopRow } from './loops.ts';

export const BAD_SINCE = words('now_bad_since').plain;
export const MOVES_MAX = 50;
/** The latest moment a date can hold. */
const LAST_MOMENT = 8.64e15;

type BoardStage = 'triage' | 'held' | 'dropped' | 'ready' | 'building' | 'tests' | 'review' | 'merging' | 'merged';

/** The columns that say how a task's loop and computer are doing; `p` is the project, `l` its loop and `m` its machine. */
export const LOOP_FIELDS = `p.setup_state, p.machine_id, p.created_at AS project_made_at, l.state AS loop_state, l.engineers_max,
  l.state_reason_code AS loop_code, l.state_reason_tech AS loop_tech, l.state_reason_plain AS loop_plain,
  ${hasWorkLoop('p.id')} AS others_run,
  m.name AS machine_name, m.state AS machine_state, m.last_seen_at AS machine_seen_at`;

/** The column that says whether task `t` has a merge that nobody has taken yet (for awayWhy). */
export const MERGE_QUEUED = `EXISTS (SELECT 1 FROM jobs WHERE jobs.task_id=t.id AND jobs.kind='merge' AND jobs.state='queued') AS merge_queued`;

export interface LoopFields {
  setup_state: LoopRow['setup_state']; machine_id: string | null; project_made_at: number; loop_state: string | null; engineers_max: number | null;
  /** 1 when some loop of the project takes work, whichever loop this row's task is shown with. */
  others_run: number;
  loop_code: string | null; loop_tech: string | null; loop_plain: string | null;
  machine_name: string | null; machine_state: string | null; machine_seen_at: number | null;
}

export interface TaskRow extends LoopFields {
  id: string; title: string; kind: string; stage: BoardStage; stage_since: number; priority: Priority; severity: Priority | null;
  queue_pin: number; assignee_owner: number; merged_at: number | null; merged_sha: string | null; goal_rank: number | null;
  project_id: string; project_name: string;
  phase: string | null; phase_since: number | null; cause_code: string | null; cause_tech: string | null; cause_plain: string | null;
  person_name: string | null; person_template: string | null; person_tier: string | null;
  merge_queued: number;
  attempt_n: number | null; fail_code: string | null; fail_tech: string | null; fail_plain: string | null;
}

export const say = (code: WordCode, params: WordParams = {}): Words => { const w = words(code, params); return { tech: w.tech, plain: w.plain }; };

/** A recorded text, its gaps filled from its code; null when nothing was recorded. */
export function recorded(code: string | null, tech: string | null, plain: string | null): Words | null {
  if (!code && !tech && !plain) return null;
  const w = words(code ?? '');
  return { tech: tech || w.tech || 'no technical text recorded', plain: plain || w.plain };
}

export function startOfDay(sent: string | undefined): number {
  const ms = sent !== undefined && /^\d+$/.test(sent) ? Number(sent) : NaN;
  if (!(ms <= LAST_MOMENT)) throw refusal(400, 'now_bad_since');
  return ms;
}

const TASK_COLUMNS = `SELECT t.id, t.title, t.kind, t.stage, t.stage_since, t.priority, t.severity, t.queue_pin, t.assignee_owner, t.merged_at, t.merged_sha,
      g.rank AS goal_rank, t.project_id, p.name AS project_name, ${LOOP_FIELDS}, ${MERGE_QUEUED},
      ph.phase, ph.started_at AS phase_since, ph.cause_code, ph.cause_tech, ph.cause_plain,
      pe.name AS person_name, pe.template AS person_template, pe.model_tier AS person_tier,
      (SELECT max(n) FROM attempts WHERE task_id=t.id) AS attempt_n, a.fail_code, a.fail_tech, a.fail_plain
    FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN loops l ON l.id=${taskLoopSql('t')} LEFT JOIN machines m ON m.id=p.machine_id LEFT JOIN goals g ON g.id=t.goal_id LEFT JOIN people pe ON pe.id=t.assignee_person_id
      LEFT JOIN phases ph ON ph.id=(SELECT id FROM phases WHERE task_id=t.id AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1)
      LEFT JOIN attempts a ON a.id=(SELECT id FROM attempts WHERE task_id=t.id AND ended_at IS NOT NULL ORDER BY n DESC LIMIT 1)`;

/** The ready tasks in the order the loop takes them: the ones the owner keeps come last. */
function readyInOrder(rows: TaskRow[]): TaskRow[] {
  const pick = (t: TaskRow): PickTask => ({
    id: t.id, title: t.title, kind: t.kind, priority: t.priority, severity: t.severity, queuePin: t.queue_pin, goalRank: t.goal_rank, files: [], solo: false, since: t.stage_since,
  });
  // The loop never takes a task the owner keeps, so those come after the ones it will take.
  return rows.filter((t) => t.stage === 'ready').sort((a, b) => a.assignee_owner - b.assignee_owner || compareTasks(pick(a), pick(b)));
}

/** The board's tasks; with a project id, only that project's. */
export function boardTasks(db: DatabaseSync, since: number, project: string | null = null): TaskRow[] {
  const rows = db.prepare(`${TASK_COLUMNS}
    WHERE (t.stage IN ('ready','building','tests','review','merging') OR (t.stage='merged' AND t.merged_at >= ?)) AND (? IS NULL OR t.project_id=?)
    ORDER BY t.stage_since, t.id`).all(since, project, project) as unknown as TaskRow[];
  const merged = rows.filter((t) => t.stage === 'merged').sort((a, b) => b.merged_at! - a.merged_at!);
  return [...readyInOrder(rows), ...rows.filter((t) => t.stage !== 'ready' && t.stage !== 'merged'), ...merged];
}

/**
 * What a task's status says, for any task by id: the one rule behind Now's cards and the task's own detail, so one task
 * never says two things. Null when there is no such task.
 */
export function taskStatus(db: DatabaseSync, id: string, now: number): Words | null {
  const t = db.prepare(`${TASK_COLUMNS} WHERE t.id=?`).get(id) as unknown as TaskRow | undefined;
  if (!t) return null;
  if (t.stage === 'triage') return triageStatus(t, now, triageLeased(db, t.id), ideaWhy(db, t, now) ?? limitWhy(db, t, now));
  if (t.stage !== 'ready') return statusOf(t, now, 0, splitWhy(db, t, now));
  const queue = db.prepare(`${TASK_COLUMNS} WHERE t.stage='ready' AND t.project_id=? ORDER BY t.stage_since, t.id`).all(t.project_id) as unknown as TaskRow[];
  return statusOf(t, now, placesAhead(readyInOrder(queue)).get(t.id), null, sampleStillWhy(db, t));
}

/**
 * The line of a task's own detail: that of its card, by the card's own rule. `problem` is the last failure the card
 * would show. A task with no card on the board (being shaped, held, dropped) has none, as has one that is not there.
 */
export function taskLine(db: DatabaseSync, id: string, now: number, problem: Words | null): BoardCard['line'] {
  const t = db.prepare(`${TASK_COLUMNS} WHERE t.id=?`).get(id) as unknown as TaskRow | undefined;
  if (!t || t.stage === 'triage' || t.stage === 'held' || t.stage === 'dropped') return undefined;
  return lineOf(t, now, problem);
}

/**
 * Why a task whose loop is not running is not being taken: the loop's own reason (its recorded one, or the one for
 * stopping, being set up, ready to start, or no computer chosen). Null when the loop is running. Now's cards and the answer to Ask use this one rule.
 */
export function loopWhy(t: LoopFields & { stage?: string }): Words | null {
  if (t.loop_state === 'running') return null;
  // A ready task is shown with the loop that does not run although another one does: only a new feature can be.
  if (t.stage === 'ready' && t.others_run) return say('waiting_build_loop');
  const w = reasonOf({ setup_state: t.setup_state, machine_id: t.machine_id, engineers_max: t.engineers_max, code: t.loop_code, tech: t.loop_tech, plain: t.loop_plain }, (t.loop_state ?? 'setting_up') as LoopState);
  return { tech: w.tech, plain: w.plain };
}

/**
 * Why a held task that waits to be split cannot be split, whatever its recorded wait says. With no loop of its project
 * running it is the loop's own reason, as for a ready task, since nothing happens until a loop is started. With one running
 * it is its computer, when none is chosen or the chosen one stopped answering. Null otherwise. A split runs under any running loop of the project
 * (project-loops.ts `projectLoop`), so a stopped Build loop beside a running maintenance loop holds nothing.
 * Worked out when read, never stored. The task's detail and the answer to Ask use this one rule.
 */
export function splitWhy(db: DatabaseSync, t: LoopFields & { id: string; stage: string }, now: number): Words | null {
  if (t.stage !== 'held' || !splitNotBegun(db, t.id)) return null;
  if (!t.others_run) return loopWhy(t);
  return t.machine_id === null ? say('loop_running_no_machine') : machineAway(t, now);
}

/** A shaping task with one of these recorded does not start when the computer is back, so it keeps its own words. */
const NOT_WAITING_FOR_MACHINE = ['triage_stopped', 'triage_machine_stopped'];

/**
 * Why a ready or shaping task of a running loop waits when its project has no computer chosen, so that none will ever take
 * it; null otherwise. As awayWhy, not for a task the owner keeps or one whose shaping has stopped. A task that waits to be
 * split is splitWhy's.
 */
export function noMachineWhy(t: LoopFields & { stage: string; assignee_owner: number; cause_code: string | null }): Words | null {
  if (t.machine_id !== null || t.loop_state !== 'running' || t.assignee_owner) return null;
  const waits = t.stage === 'ready' || (t.stage === 'triage' && !NOT_WAITING_FOR_MACHINE.includes(t.cause_code ?? ''));
  return waits ? say('loop_running_no_machine') : null;
}

/**
 * Why a ready task of a sample project that stands still (standsStill) waits: no team works on it, so no turn ever comes.
 * Null otherwise. Only for a task of a running loop that would else be said to wait for its turn, and only for a wait that
 * began once its project was there: the sample data's own ready-made waits begin before, and keep their words.
 * Worked out when read, never stored. Now's cards, the task's detail and the answer to Ask use this one rule.
 */
export function sampleStillWhy(db: DatabaseSync, t: LoopFields & {
  project_id: string; stage: string; stage_since: number; assignee_owner: number; phase_since: number | null; cause_code: string | null;
}, params: WordParams = {}): Words | null {
  if (t.stage !== 'ready' || t.assignee_owner || t.loop_state !== 'running') return null;
  if ((t.cause_code ?? 'waiting_start') !== 'waiting_start' || (t.phase_since ?? t.stage_since) < t.project_made_at) return null;
  return standsStill(db, t.project_id) ? say('waiting_sample', params) : null;
}

/**
 * That the computer stopped answering ('asleep'; one that is 'offline' never said hello and changes nothing), with its name
 * and since when; null when it did not.
 */
function machineAway(t: Pick<LoopFields, 'machine_state' | 'machine_name' | 'machine_seen_at'>, now: number): Words | null {
  if (t.machine_state !== 'asleep') return null;
  return say('waiting_machine_away', { machineName: t.machine_name ?? undefined, since: t.machine_seen_at === null ? undefined : localTime(t.machine_seen_at, now) });
}

/**
 * Why a task waits when its computer is away (machineAway), or null when it does not wait for that; a task that waits to be
 * split is splitWhy's. Worked out when read, never stored. A ready or shaping task needs a running loop. Started work also
 * goes on in a loop that is stopping: it waits for the computer when it waits for its tests or review, when its queued
 * review is held for a usage limit, the pace, the reserve or the owner's own limit (only a claim by that computer renews
 * the reason, so the time it names may have passed), when its finished change is kept while one step rests (the recorded time of that step may
 * have passed), when its merge is queued with no cause recorded (`merge_queued`), and when its tests are not handed out
 * because that computer said it cannot keep the AI inside the project folder ('waiting_sandbox': only that computer can
 * say otherwise). A merge that was taken is under way.
 */
export function awayWhy(t: LoopFields & { stage: string; assignee_owner: number; cause_code: string | null; merge_queued?: number }, now: number): Words | null {
  if (t.assignee_owner || t.cause_code === 'asleep') return null;
  const running = t.loop_state === 'running';
  const waits = t.stage === 'ready' ? running
    : t.stage === 'triage' ? running && !NOT_WAITING_FOR_MACHINE.includes(t.cause_code ?? '')
    : (running || t.loop_state === 'stopping') && startedWaits(t.stage, t.cause_code, !!t.merge_queued);
  return waits ? machineAway(t, now) : null;
}

/** The holds under which a review stays queued. Until the computer is back it cannot start, whenever the hold ends. */
const HELD_REVIEW = ['waiting_limit', 'waiting_pace', 'waiting_reserve', 'waiting_own_limit'];

/** Is this started work waiting for something only its computer can do (awayWhy)? */
function startedWaits(stage: string, cause: string | null, mergeQueued: boolean): boolean {
  if (stage !== 'tests' && stage !== 'review' && stage !== 'merging') return false;
  if (cause === 'waiting_retry_kept') return true;
  if (stage === 'merging') return cause === null && mergeQueued;
  if (stage === 'review' && HELD_REVIEW.includes(cause ?? '')) return true;
  if (stage === 'tests' && cause === 'waiting_sandbox') return true;
  return cause === 'waiting_tests' || cause === 'waiting_review';
}

const causeOf = (t: TaskRow) => recorded(t.cause_code, t.cause_tech, t.cause_plain);
const waitOf = (t: TaskRow): Words => causeOf(t) ?? say('waiting_start');

/** For each ready task the owner does not keep: how many ready tasks of its own project the loop takes first. `tasks` has the ready ones in that order. */
function placesAhead(tasks: TaskRow[]): Map<string, number> {
  const seen = new Map<string, number>(), ahead = new Map<string, number>();
  for (const t of tasks) {
    // A new feature that waits for the Build loop, while another loop works, is in nobody's way.
    if (t.stage !== 'ready' || t.assignee_owner || (t.loop_state !== 'running' && t.others_run)) continue;
    const n = seen.get(t.project_id) ?? 0;
    ahead.set(t.id, n); seen.set(t.project_id, n + 1);
  }
  return ahead;
}
const minutesSince = (at: number, now: number) => Math.max(0, Math.floor((now - at) / 60_000));

/**
 * That a usage limit holds the shaping of a task (shapingLimit), in the words of that wait; null when none does. Only for a
 * task of a running loop whose computer answers, that the owner does not keep and that has no other reason recorded.
 * Worked out when read, never stored. Now's idle line (shapingWhy), the task's detail and the answer to Ask use this one rule.
 */
export function limitWhy(db: DatabaseSync, t: LoopFields & { id: string; project_id: string; stage: string; assignee_owner: number; cause_code: string | null }, now: number): Words | null {
  if (t.stage !== 'triage' || t.assignee_owner || t.loop_state !== 'running' || (t.cause_code ?? 'waiting_pm') !== 'waiting_pm' || awayWhy(t, now)) return null;
  const hold = shapingLimit(db, t, now);
  return hold && say('waiting_limit', hold.phase.cause!.params);
}

/** Does the product manager have this task's job now? */
const triageLeased = (db: DatabaseSync, taskId: string): boolean => !!db.prepare(`SELECT 1 FROM jobs WHERE task_id=? AND ${TRIAGE_JOBS} AND state='leased'`).get(taskId);

/**
 * Why an idea's task of a paused project waits to be shaped. Such an idea is still shaped (shapesWhilePaused), so the
 * loop's pause is not the reason: it is what Plan says of it (loopWaitNote), else what was recorded. Null for any other
 * task, and for one the owner keeps or the product manager is working on. Worked out when read, never stored. The task's
 * detail and the answer to Ask use this one rule.
 */
export function ideaWhy(db: DatabaseSync, t: { id: string; project_id: string; stage: string; assignee_owner: number; cause_code: string | null; cause_tech: string | null; cause_plain: string | null }, now: number): Words | null {
  if (t.stage !== 'triage' || t.assignee_owner) return null;
  const idea = db.prepare("SELECT i.id FROM tasks t JOIN ideas i ON i.id=t.source_ref WHERE t.id=? AND t.source='idea'").get(t.id) as { id: string } | undefined;
  if (!idea || !shapesWhilePaused(db, t.project_id) || triageLeased(db, t.id)) return null;
  const note = loopWaitNote(db, 'idea_shape_waiting', t.project_id, { id: idea.id, taskId: t.id }, now);
  return note ? { tech: note.tech, plain: note.plain } : recorded(t.cause_code, t.cause_tech, t.cause_plain) ?? say('waiting_pm');
}

/**
 * Why a task being shaped waits, the first that fits, as Ask orders it; `shaping` says the product manager has its job now
 * and `held` is what goes before the loop's and the recorded reason: a paused project's idea (ideaWhy), else the usage
 * limit that holds it (limitWhy).
 */
function triageStatus(t: TaskRow, now: number, shaping: boolean, held: Words | null = null): Words {
  if (t.assignee_owner) return say('assign_owner');
  return awayWhy(t, now) ?? noMachineWhy(t) ?? (shaping ? say('status_triage') : held ?? loopWhy(t) ?? causeOf(t) ?? say('waiting_pm'));
}

/**
 * What is happening to a task and for how long. The board adds the project's name and, once merged, the time. `unsplit` is
 * why a held task's split cannot begin (splitWhy), which goes before what was recorded. `still` is why a ready task of a
 * sample project gets no turn (sampleStillWhy).
 */
function statusOf(t: TaskRow, now: number, ahead = 0, unsplit: Words | null = null, still: Words | null = null): Words {
  // These are not on the board, but the task's detail says them.
  if (t.stage === 'held') return unsplit ?? causeOf(t) ?? say('held');
  if (t.stage === 'triage') return triageStatus(t, now, false);
  if (t.stage === 'dropped') return say('status_dropped');
  if (t.stage === 'merged') return say('status_merged', { sha: t.merged_sha ?? undefined });
  if (t.stage === 'ready' && t.assignee_owner) return say('assign_owner');
  const minutes = minutesSince(t.phase_since ?? t.stage_since, now);
  if (t.stage !== 'ready' && !causeOf(t) && !awayWhy(t, now)) return say(`status_${t.stage}`, { n: t.attempt_n ?? undefined, minutes });
  // Only a plain wait for its turn gets a place in the queue; any other recorded cause says what it says.
  // A ready task of a loop that is not running is not waiting for its turn: the loop is why.
  const waitsForTurn = !causeOf(t) || t.cause_code === 'waiting_start';
  const loop = t.stage === 'ready' ? loopWhy(t) : null;
  const wait = awayWhy(t, now) ?? noMachineWhy(t) ?? loop ?? still ?? (t.stage === 'ready' && ahead >= 1 && waitsForTurn ? say('waiting_start', { ahead }) : waitOf(t)), lasted = say('status_lasted', { minutes });
  return { tech: `${wait.tech} · ${lasted.tech}`, plain: `${wait.plain} ${lasted.plain}` };
}

/**
 * The card's line, from what its words say: started work with no cause to wait, its computer's absence included, is moving; anything else failed when the
 * card shows a problem (nobody is at work on it since), and waits when it does not. A merged card has none.
 */
function lineOf(t: TaskRow, now: number, problem: Words | null): BoardCard['line'] {
  if (t.stage === 'merged') return undefined;
  const started = t.stage === 'building' || t.stage === 'tests' || t.stage === 'review' || t.stage === 'merging';
  if (started && !causeOf(t) && !awayWhy(t, now)) return 'moving';
  return problem ? 'failed' : 'waiting';
}

/** Who has the task. Nothing once merged; the owner's own wording when kept; the person's name, and for the technical view their template and tier. */
function assigneeOf(t: TaskRow): Words | null {
  if (t.stage === 'merged') return null;
  if (t.assignee_owner) return say('assign_owner');
  if (t.person_name) return { tech: `${t.person_template} · ${t.person_name} · ${t.person_tier}`, plain: t.person_name };
  return t.stage === 'ready' ? say('assign_none') : null;
}

/** The stuck detector's verdict for a task under its own loop's limits (taskStuckLimitsReader), worded in both wordings; null when the task is moving or merged. */
export function stuckOf(db: DatabaseSync, read: StatementSync, t: Pick<TaskRow, 'id' | 'stage' | 'stage_since'>, now: number, limits: StuckLimits): Words | null {
  if (t.stage === 'merged') return null;
  const rows = read.all(t.id) as unknown as { n: number; outcome: string | null; counted: number; fail_code: string | null }[];
  const verdict = detectStuck({
    now, stage: t.stage, stageSince: t.stage_since, limitWait: limitWait(db, t.id, t.stage_since, now),
    attempts: rows.map((a) => ({ n: a.n, outcome: a.outcome, counted: a.counted === 1, failCode: a.fail_code })),
  }, limits);
  return verdict.stuck ? say(verdict.code, verdict.params) : null;
}

function card(t: TaskRow, now: number, ahead = 0, stuck: Words | null = null, still: Words | null = null): BoardCard {
  const problem = t.stage === 'merged' ? null : recorded(t.fail_code, t.fail_tech, t.fail_plain);
  const assignee = assigneeOf(t);
  // The same cases in which assigneeOf words a person.
  const person = t.stage === 'merged' || t.assignee_owner ? null : t.person_name;
  const line = lineOf(t, now, problem);
  return {
    id: t.id, stage: t.stage, priority: t.priority, title: t.title, projectName: t.project_name, status: statusOf(t, now, ahead, null, still),
    ...(line && { line }),
    ...(assignee && { assignee }), ...(person && { person }), ...(problem && { problem }), ...(stuck && { stuck }), ...(t.stage === 'merged' && { mergedAt: t.merged_at! }),
  };
}

function redLines(db: DatabaseSync, now: number, project: string | null = null): RedMain[] {
  const rows = db.prepare(`SELECT p.id, p.name, p.stage, p.red_since, p.red_code, p.red_tech, p.red_plain, r.id AS repair_id, r.title AS repair_title
    FROM projects p LEFT JOIN tasks r ON r.id=(SELECT id FROM tasks WHERE project_id=p.id AND kind='repair' AND stage NOT IN ('merged','dropped') ORDER BY created_at DESC, seq DESC LIMIT 1)
    WHERE p.red_since IS NOT NULL AND (? IS NULL OR p.id=?) ORDER BY p.red_since, p.key`).all(project, project) as unknown as {
    id: string; name: string; stage: ProjectStage; red_since: number; red_code: string | null; red_tech: string | null; red_plain: string | null; repair_id: string | null; repair_title: string | null;
  }[];
  return rows.map((p) => {
    // Worded from what is true now: the recorded text is as old as the last run. It stands when no red run is on record.
    const live = redMainWords(db, p.id);
    return {
      projectName: p.name,
      status: live ? { tech: live.tech, plain: live.plain } : recorded(p.red_code, p.red_tech, p.red_plain) ?? say(`red_main_${p.stage}`, { project: p.name }),
      why: say('red_main_why', { minutes: minutesSince(p.red_since, now), stage: p.stage, other: p.repair_id ?? undefined, otherTitle: p.repair_title ?? undefined, search: p.stage === 'maintained' ? bisectStanding(db, p.id) : undefined }),
    };
  });
}

/**
 * The projects with a running loop that takes tasks whose full test run stands still (suiteStandingStill). Why is what
 * the history recorded since it began; a run of lost ones may have recorded nothing yet. That text promises a try every
 * 30 minutes, so without a rest the plain one says instead what happens next; the technical one keeps the detail.
 * When no try can start (no computer, no whole-suite commands, computer asleep) that is the reason, with the recorded
 * technical text behind its own.
 */
function untestedLines(db: DatabaseSync, now: number, project: string | null): RedMain[] {
  const rows = db.prepare(`SELECT p.id, p.name, p.machine_id, p.check_config, m.name AS machine_name, m.state AS machine_state, m.last_seen_at AS machine_seen_at
    FROM projects p LEFT JOIN machines m ON m.id=p.machine_id WHERE (? IS NULL OR p.id=?) AND ${hasWorkLoop('p.id')} ORDER BY p.key`)
    .all(project, project) as unknown as (Pick<LoopFields, 'machine_id' | 'machine_name' | 'machine_state' | 'machine_seen_at'> & { id: string; name: string; check_config: string })[];
  const reason = db.prepare(`SELECT text_code, text_tech, text_plain FROM events
    WHERE project_id=? AND text_code IN ('batch_not_run','batch_lost_often') AND at >= ? ORDER BY at DESC, rowid DESC LIMIT 1`);
  return rows.flatMap((p) => {
    const still = suiteStandingStill(db, p.id);
    if (!still) return [];
    const e = reason.get(p.id, still.since) as { text_code: string; text_tech: string | null; text_plain: string | null } | undefined;
    const last = (e && recorded(e.text_code, e.text_tech, e.text_plain)) ?? say('batch_not_run', { project: p.name });
    const state = suiteRunState(db, p.id, now);
    const blocked = p.machine_id === null ? say('loop_running_no_machine')
      : state !== 'going' && !readCheckConfig(p.check_config).full.length ? say('suite_no_command', { project: p.name })
        : machineAway(p, now);
    const why = blocked ? { tech: `${blocked.tech} · ${last.tech}`, plain: blocked.plain }
      : state === 'resting' ? last : { tech: last.tech, plain: say('suite_next_try', { project: p.name, going: state === 'going' }).plain };
    return [{
      projectName: p.name,
      status: say('suite_standing_still', { project: p.name, since: localTime(still.since, now), cause: still.cause }),
      why,
    }];
  });
}

/**
 * The project to name in front of a reason, `from` being the one it speaks of: only when none is chosen and there are
 * several. Undefined otherwise.
 */
function projectNamed(db: DatabaseSync, from: string | null, project: string | null): Words | undefined {
  if (project !== null || from === null || (db.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n < 2) return undefined;
  const p = db.prepare('SELECT key, name FROM projects WHERE id=?').get(from) as { key: string; name: string };
  return { tech: p.key, plain: p.name };
}

/**
 * How many tasks are in this wait, with the cause of the one that has waited longest, one whose computer answers first,
 * and the project that cause is of (projectNamed).
 */
function waiting(db: DatabaseSync, tasks: TaskRow[], now: number, project: string | null, stage: BoardStage, phase: string, only: (t: TaskRow) => boolean = () => true): Waiting {
  const all = tasks.filter((t) => t.stage === stage && t.phase === phase && !t.assignee_owner && only(t)).sort((a, b) => a.phase_since! - b.phase_since!);
  const first = all.find((t) => !awayWhy(t, now)) ?? all[0];
  if (!first) return { count: 0, cause: say('waiting_nothing') };
  const whyOf = (t: TaskRow) => awayWhy(t, now) ?? waitOf(t);
  const { why, from } = speaksOf(whyOf(first), all.map((t) => ({ t, why: whyOf(t) })));
  const named = projectNamed(db, from, project);
  return { count: all.length, cause: why, ...(named && { project: named }) };
}

/** An idle reason and the id of the one project it speaks of; null for a general one and for one that speaks for several. */
interface Idle { why: Words; from: string | null }

/** The id when all of them are the same one; else null. */
const sole = (ids: string[]): string | null => new Set(ids).size === 1 ? ids[0]! : null;

/**
 * A reason picked from these tasks' reasons. It is one project's own unless a task of another project gives the very
 * same words (one computer that serves both is away), and then it speaks for both.
 */
const speaksOf = (why: Words, all: { t: TaskRow; why: Words | null }[]): Idle =>
  ({ why, from: sole(all.filter((a) => a.why?.tech === why.tech && a.why.plain === why.plain).map((a) => a.t.project_id)) });

/**
 * Why started work stands still when all of it, in loops that run or are stopping, waits for a computer that is away: the
 * reason of the one that has waited longest. Null when there is none, or when any of it does not wait for that.
 */
function startedAway(tasks: TaskRow[], now: number): Idle | null {
  const all = longestWaiting(startedWork(tasks)).map((t) => ({ t, why: awayWhy(t, now) }));
  const why = longestAway(all.map((a) => a.why));
  return why && speaksOf(why, all);
}

/** These tasks, the one that has waited longest first. */
const longestWaiting = (tasks: TaskRow[]): TaskRow[] => {
  const since = (t: TaskRow) => t.phase_since ?? t.stage_since;
  return tasks.sort((a, b) => since(a) - since(b));
};

/** The started work of loops that run or are stopping, but for what the owner keeps. */
const startedWork = (tasks: TaskRow[]): TaskRow[] =>
  tasks.filter((t) => ['building', 'tests', 'review', 'merging'].includes(t.stage) && (t.loop_state === 'running' || t.loop_state === 'stopping') && !t.assignee_owner);

/** The first of these reasons when every one of them is there; else null. */
const longestAway = (reasons: (Words | null)[]): Words | null => reasons.every(Boolean) ? reasons[0] ?? null : null;

/**
 * The recorded waits that say what holds work up: a usage limit, the pace, the reserve, the owner's own limit or a rest.
 * Any other one is an ordinary wait, or stopped work. Started work can also rest with its finished change kept ('waiting_retry_kept').
 */
const HELD_UP = ['waiting_limit', 'waiting_pace', 'waiting_reserve', 'waiting_own_limit', 'waiting_retry'];

/**
 * Every recorded wait that says why started work stands still, on the idle line. 'waiting_sandbox' is one: tests that are
 * not handed to a computer that cannot keep the AI inside the project folder.
 */
const STARTED_WAITS = [...HELD_UP, 'waiting_retry_kept', 'waiting_tests', 'waiting_review', 'waiting_red', 'waiting_reader', 'waiting_sandbox'];

/**
 * The reason to say when every one of these tasks is held up: that of one whose computer answers, else of the first in
 * the order given. Null when there is none, or when any has no reason.
 */
const heldUpWhy = (held: { t: TaskRow; why: Words | null }[]): Idle | null => {
  const answers = ({ t }: { t: TaskRow }) => Number(t.machine_id !== null && t.machine_state !== 'asleep');
  // The sort keeps the given order within each of the two.
  const why = longestAway(held.sort((a, b) => answers(b) - answers(a)).map((h) => h.why));
  return why && speaksOf(why, held);
};

/**
 * What says more than "nothing is ready" about the tasks that wait to be shaped or split, or null. These are the splits not
 * begun in projects where a loop runs, and the tasks in triage of a running loop, not kept by the owner, with no job for the
 * product manager waiting to be taken. Neither is among the board's tasks.
 *
 * A task the product manager is shaping now, on a computer that answers, comes first: work goes on. Then why the others
 * stand still, when every one of them is held up by a computer that is away or not chosen (what splitWhy, awayWhy and
 * noMachineWhy say of it), by a recorded wait of HELD_UP, or by a usage limit that no wait records yet (limitWhy): that of
 * one whose computer answers, else of the one that has waited longest. A task whose
 * shaping has stopped (NOT_WAITING_FOR_MACHINE) is not among those; it is named only when there is no other. A held task
 * that does not wait to be split, such as one whose split has stopped and asked the owner, is not looked at (idleWhy).
 */
function shapingWhy(db: DatabaseSync, now: number, project: string | null): Idle | null {
  const rows = db.prepare(`${TASK_COLUMNS} WHERE (t.stage='held' OR (t.stage='triage' AND t.assignee_owner=0
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.task_id=t.id AND ${TRIAGE_JOBS} AND jobs.state='queued')))
      AND (? IS NULL OR t.project_id=?) ORDER BY t.stage_since, t.id`).all(project, project) as unknown as TaskRow[];
  /** The tasks whose job the product manager has now. */
  const leased = new Set((db.prepare(`SELECT task_id FROM jobs WHERE ${TRIAGE_JOBS} AND state='leased'`).all() as { task_id: string }[]).map((j) => j.task_id));
  const open = rows.filter((t) => t.stage === 'triage' ? t.loop_state === 'running' : t.others_run && splitNotBegun(db, t.id));
  if (open.some((t) => leased.has(t.id) && t.machine_state !== 'asleep')) return { why: say('idle_shaping'), from: null };
  const stopped = (t: TaskRow) => t.stage === 'triage' && !leased.has(t.id) && NOT_WAITING_FOR_MACHINE.includes(t.cause_code ?? '');
  const reasons = open.filter((t) => !stopped(t)).map((t) => ({
    t,
    why: (t.stage === 'triage' ? awayWhy(t, now) ?? noMachineWhy(t) : splitWhy(db, t, now))
      ?? (HELD_UP.includes(t.cause_code ?? '') ? causeOf(t) : null) ?? limitWhy(db, t, now),
  }));
  if (reasons.length) return heldUpWhy(reasons);
  const first = open.find(stopped);
  return first ? { why: say('idle_shaping_stopped', { other: first.id, otherTitle: first.title }), from: first.project_id } : null;
}

/**
 * The states of the loops that take tasks, of one project or of all. By project_id on purpose: a maintenance loop counts as
 * much as the Build loop. A checking loop takes no task, so whether it runs says nothing about why no task moves.
 */
const workStates = (db: DatabaseSync, project: string | null): string[] =>
  (db.prepare(`SELECT DISTINCT state FROM loops WHERE job IN ${WORK_JOBS} AND (? IS NULL OR project_id=?)`).all(project, project) as { state: string }[]).map((l) => l.state);

/** Does a checking loop run that the owner is shown? */
const checksRun = (db: DatabaseSync, project: string | null): boolean =>
  db.prepare(`SELECT 1 FROM loops l WHERE l.job='check' AND l.state='running' AND (? IS NULL OR l.project_id=?)
    AND ${SHOWN_LOOP}`).get(project, project) !== undefined;

/**
 * Why the started work stands still, when every piece of it waits for a computer that is away or has a recorded wait of
 * STARTED_WAITS: that of one whose computer answers, else of the one that has waited longest. Null when there is no
 * started work or any of it has no such cause.
 */
const startedWhy = (tasks: TaskRow[], now: number): Idle | null =>
  heldUpWhy(longestWaiting(startedWork(tasks)).map((t) => ({ t, why: awayWhy(t, now) ?? (STARTED_WAITS.includes(t.cause_code ?? '') ? causeOf(t) : null) })));

/** A stopping loop: it finishes what it has started, and what that work waits for when all of it stands still. */
function stoppingWhy(db: DatabaseSync, tasks: TaskRow[], now: number, project: string | null): Idle {
  const away = startedAway(tasks, now);
  if (away) return away;
  const loops = db.prepare(`SELECT id, project_id FROM loops WHERE job IN ${WORK_JOBS} AND state='stopping' AND (? IS NULL OR project_id=?)`)
    .all(project, project) as { id: string; project_id: string }[];
  const held = startedHeld(db, loops);
  // The projects whose started work the sentence is about: each of them alone would say it too.
  if (held) return { why: say('loop_stopping_held', held), from: sole(loops.filter((l) => startedHeld(db, [l])).map((l) => l.project_id)) };
  const stopping = say('loop_stopping'), why = startedWhy(tasks, now)?.why, from = sole(loops.map((l) => l.project_id));
  return { why: why ? { tech: `${stopping.tech} · ${why.tech}`, plain: `${stopping.plain} ${why.plain}` } : stopping, from };
}

/**
 * Why the first ready task that no running loop takes waits, in the words of its card: of those the owner does not keep, in
 * the order they are taken. Null when there is none. One of a project that is still being set up, with no loop of its own
 * that takes work, waits for the setup and not for a loop, so it is not spoken of.
 */
const waitsForLoop = (tasks: TaskRow[]): Idle | null => {
  const all = tasks.filter((t) => t.stage === 'ready' && !t.assignee_owner && t.loop_state !== 'running' && (t.others_run || t.setup_state === 'ready'))
    .map((t) => ({ t, why: loopWhy(t) }));
  const why = all[0]?.why;
  return why ? speaksOf(why, all) : null;
};

/**
 * Why nobody is at work, and the project that reason is of. `tasks` has the ready ones in the order they are taken. When no
 * task is ready and there is started work, what holds it up is said if all of it is held up: by a computer that is away
 * (awayWhy) or by a recorded wait, in the words its card uses (startedWhy, also after the words of a loop that is stopping).
 * When nothing else explains why no task is ready, and there is no started work, the tasks an open question holds are
 * said: the next move is the owner's.
 * A ready task that no running loop takes, while some other loop runs (also one that only looks around), gives its own
 * reason (waitsForLoop): "nothing is ready" is said only when that is true.
 */
function idleOf(db: DatabaseSync, tasks: TaskRow[], now: number, project: string | null): Idle {
  const general = (why: Words): Idle => ({ why, from: null });
  const states = workStates(db, project);
  if (!states.includes('running')) {
    if (states.includes('stopping')) return stoppingWhy(db, tasks, now, project);
    if (!checksRun(db, project)) return general(say('idle_no_loop'));
    return waitsForLoop(tasks) ?? general(say('idle_only_checks'));
  }
  const ready = tasks.filter((t) => t.stage === 'ready' && t.loop_state === 'running' && !t.assignee_owner);
  // One whose computer answers says more about what happens next than one whose computer is away, and either of those
  // more than one whose project has no computer chosen. A task of a sample project that stands still says nothing about
  // real work, so it is spoken of only when every ready task stands still, and then with its project's name.
  const moving = ready.filter((t) => !sampleStillWhy(db, t));
  const pool = moving.length ? moving : ready;
  const chosen = pool.filter((t) => t.machine_id !== null);
  const next = chosen.find((t) => t.machine_state !== 'asleep') ?? chosen[0] ?? pool[0];
  if (next) {
    const whyOf = (t: TaskRow) => awayWhy(t, now) ?? noMachineWhy(t);
    const still = whyOf(next) ? null : sampleStillWhy(db, next, { project: next.project_name, n: ready.filter((t) => t.project_id === next.project_id).length });
    // The sample sentence names its project itself.
    return still ? general(still) : speaksOf(whyOf(next) ?? waitOf(next), pool.map((t) => ({ t, why: whyOf(t) ?? waitOf(t) })));
  }
  const stands = startedAway(tasks, now) ?? waitsForLoop(tasks);
  if (stands) return stands;
  // Started work is not explained by what holds shaping, a split or an answer. Any of it that moves keeps the usual line.
  if (startedWork(tasks).length) return startedWhy(tasks, now) ?? general(say('idle_nothing_ready'));
  const unshaped = shapingWhy(db, now, project);
  if (unshaped) return unshaped;
  const held = tasksHeldByQuestion(db, project);
  return general(held ? say('idle_needs_you', { n: held }) : say('idle_nothing_ready'));
}

/** Why nobody is at work, in words alone. */
export const idleWhy = (db: DatabaseSync, tasks: TaskRow[], now: number, project: string | null = null): Words => idleOf(db, tasks, now, project).why;

/**
 * Why nobody is at work, with the project the reason is of when it has to be said (projectNamed).
 * Now's figures and Ask's first line both use it.
 */
export function idleNamed(db: DatabaseSync, tasks: TaskRow[], now: number, project: string | null): Pick<NowFigures, 'idle' | 'idleProject'> {
  const { why, from } = idleOf(db, tasks, now, project);
  const named = projectNamed(db, from, project);
  return { idle: why, ...(named && { idleProject: named }) };
}

/**
 * How many engineers are at work. One builds or reviews, as the engine counts it; one whose work waits for something is
 * not at work. A loop that is stopping still has its engineers at work on what they started.
 */
export const atWorkOf = (tasks: TaskRow[]) =>
  tasks.filter((t) => (t.loop_state === 'running' || t.loop_state === 'stopping') && (t.stage === 'building' || t.stage === 'review') && !causeOf(t)).length;

/** The answering machine of the projects in scope with the most queued test runs, and what its queue says. */
function testNote(db: DatabaseSync, project: string | null) {
  const machines = db.prepare(`SELECT DISTINCT m.id, m.name, m.test_slots FROM machines m JOIN projects p ON p.machine_id=m.id
    WHERE m.state <> 'asleep' AND (? IS NULL OR p.id=?) ORDER BY m.name, m.id`).all(project, project) as { id: string; name: string; test_slots: number }[];
  let best: { m: (typeof machines)[number]; queued: string[] } | null = null;
  for (const m of machines) {
    const queued = queuedChecks(db, m.id).filter((j) => project === null || j.projectId === project).map((j) => j.projectId);
    if (queued.length && (!best || queued.length > best.queued.length)) best = { m, queued };
  }
  if (!best) return null;
  const durations = [...new Set(best.queued)].flatMap((id) => checkDurations(db, id));
  const med = median(durations);
  return testWaitNote({
    minutes: med === null ? null : Math.max(1, Math.round(med / 60_000)), slots: best.m.test_slots,
    waiting: best.queued.length, samples: durations.length, machine: best.m.name,
  });
}

export function figures(db: DatabaseSync, tasks: TaskRow[], now: number, project: string | null = null): NowFigures {
  const atWork = atWorkOf(tasks);
  // Loops on one machine share its places. A machine that is away has none to give.
  const { engineers } = db.prepare(`SELECT coalesce(sum(n), 0) AS engineers FROM (SELECT min(sum(l.engineers_max), m.engineer_slots) AS n
    FROM loops l JOIN projects p ON p.id=l.project_id JOIN machines m ON m.id=p.machine_id
    WHERE l.job IN ${WORK_JOBS} AND l.state='running' AND m.state <> 'asleep' AND (? IS NULL OR p.id=?) GROUP BY m.id)`).get(project, project) as { engineers: number };
  const note = testNote(db, project);
  return {
    atWork, engineers, ...(note && { note }),
    // With engineers at work only in loops that are stopping, idleWhy says they are stopping.
    ...(!atWork ? idleNamed(db, tasks, now, project)
      : { idle: workStates(db, project).includes('running') ? say('loop_running', { engineers: atWork }) : idleWhy(db, tasks, now, project) }),
    tests: waiting(db, tasks, now, project, 'tests', 'waiting_tests'),
    // A ready task whose loop is not running, or whose computer is away or not chosen, waits for that, which its card says; not for an engineer.
    slot: waiting(db, tasks, now, project, 'ready', 'waiting_slot', (t) => loopWhy(t) === null && !noMachineWhy(t) && !awayWhy(t, now)),
    mergedToday: tasks.filter((t) => t.stage === 'merged').length,
  };
}

/**
 * The newest moves. A recorded text does not say which task it is about, so that is put in front.
 * With all projects shown, the plain words also name the project (those of a task's move only when there is more than
 * one project), unless they or the task's title already do.
 * A claim that goes to a stronger setting records 'assigned' and 'escalated' at the same moment with the same words. Both
 * stay stored, but the list would say one thing twice, so the 'assigned' one of such a pair is left out, before the limit
 * so that it takes no place in the list. (IS, not =, so that an event with no text code is never left out.)
 */
function moves(db: DatabaseSync, project: string | null = null): TeamMove[] {
  const rows = db.prepare(`SELECT e.at, e.kind, e.text_code, e.text_tech, e.text_plain, t.id AS task_id, t.title, p.key AS project_key, p.name AS project_name
    FROM events e LEFT JOIN tasks t ON t.id=e.task_id LEFT JOIN projects p ON p.id=e.project_id WHERE (? IS NULL OR e.project_id=?)
      AND NOT (e.kind='assigned' AND e.text_code IS 'assign_escalated'
        AND EXISTS (SELECT 1 FROM events x WHERE x.task_id=e.task_id AND x.at=e.at AND x.kind='escalated' AND x.text_code=e.text_code))
    ORDER BY e.at DESC, e.rowid DESC LIMIT ?`).all(project, project, MOVES_MAX) as unknown as {
    at: number; kind: string; text_code: string | null; text_tech: string | null; text_plain: string | null; task_id: string | null; title: string | null; project_key: string | null; project_name: string | null;
  }[];
  const several = project === null && (db.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n > 1;
  const withName = (plain: string, name: string) => plain.toLowerCase().includes(name.toLowerCase()) ? plain : null;
  return rows.map((e) => {
    const text = recorded(e.text_code ?? e.kind, e.text_tech, e.text_plain)!;
    if (e.task_id) {
      const plain = `${e.title}: ${text.plain}`;
      // The technical words need no project name: the task's id starts with the project's key.
      return { at: e.at, text: { tech: `${e.task_id}: ${text.tech}`, plain: several && e.project_name ? withName(plain, e.project_name) ?? `${e.project_name} · ${plain}` : plain } };
    }
    // With all projects shown, a move of no task says which project it is about (unless its plain words already do).
    if (project === null && e.project_key && e.project_name) {
      return { at: e.at, text: { ...text, tech: `${e.project_key}: ${text.tech}`, plain: withName(text.plain, e.project_name) ?? `${e.project_name}: ${text.plain}` } };
    }
    return { at: e.at, text };
  });
}

/** Tasks the owner stopped: held with the cause 'held_stopped' (never a question, never a split) and with exactly one open wait, as Start needs, the one stopped first first. */
function stoppedTasks(db: DatabaseSync, project: string | null = null): StoppedTask[] {
  const rows = db.prepare(`SELECT t.id, t.title, p.name AS project_name, ph.cause_code, ph.cause_tech, ph.cause_plain
    FROM tasks t JOIN projects p ON p.id=t.project_id
      JOIN phases ph ON ph.id=(SELECT id FROM phases WHERE task_id=t.id AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1)
    WHERE t.stage='held' AND ph.cause_code='held_stopped'
      AND (SELECT count(*) FROM phases WHERE task_id=t.id AND ended_at IS NULL)=1 AND (? IS NULL OR t.project_id=?) ORDER BY t.stage_since, t.id`).all(project, project) as unknown as
    { id: string; title: string; project_name: string; cause_code: string; cause_tech: string | null; cause_plain: string | null }[];
  return rows.map((r) => ({ id: r.id, title: r.title, projectName: r.project_name, status: recorded(r.cause_code, r.cause_tech, r.cause_plain) ?? say('held_stopped') }));
}

/**
 * Tasks the product manager has stopped trying to shape, the one that has waited longest first. Only the owner can move
 * them, so it does not matter whether a loop runs or the computer is away. One changed since is asked about again (gaveUp).
 */
function unshapedTasks(db: DatabaseSync, project: string | null = null): StoppedTask[] {
  const rows = db.prepare(`SELECT t.id, t.title, p.name AS project_name, ph.cause_code, ph.cause_tech, ph.cause_plain
    FROM tasks t JOIN projects p ON p.id=t.project_id
      JOIN phases ph ON ph.id=(SELECT id FROM phases WHERE task_id=t.id AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1)
    WHERE t.stage='triage' AND t.assignee_owner=0 AND ph.cause_code IN (${NOT_WAITING_FOR_MACHINE.map(() => '?').join(',')})
      AND (? IS NULL OR t.project_id=?) ORDER BY ph.started_at, t.id`).all(...NOT_WAITING_FOR_MACHINE, project, project) as unknown as
    { id: string; title: string; project_name: string; cause_code: string; cause_tech: string | null; cause_plain: string | null }[];
  return rows.filter((r) => gaveUp(db, r.id))
    .map((r) => ({ id: r.id, title: r.title, projectName: r.project_name, status: recorded(r.cause_code, r.cause_tech, r.cause_plain)! }));
}

export function nowRoutes(app: Hono<Env>, ctx: EngineContext) {
  app.get('/api/now', (c) => {
    const { db } = ctx;
    const since = startOfDay(c.req.query('since'));
    const now = ctx.now();
    const project = projectId(db, c.req.query('project'));
    const tasks = boardTasks(db, since, project);
    const ahead = placesAhead(tasks);
    const attempts = stuckAttemptsReader(db);
    const limits = taskStuckLimitsReader(db);
    const answer: NowAnswer = {
      projects: (db.prepare('SELECT count(*) AS n FROM projects').get() as { n: number }).n,
      since, cards: tasks.map((t) => card(t, now, ahead.get(t.id), stuckOf(db, attempts, t, now, limits(t.id)), sampleStillWhy(db, t))), red: redLines(db, now, project), figures: figures(db, tasks, now, project), moves: moves(db, project),
    };
    const stopped = stoppedTasks(db, project);
    if (stopped.length) answer.stopped = stopped;
    const unshaped = unshapedTasks(db, project);
    if (unshaped.length) answer.unshaped = unshaped;
    const untested = untestedLines(db, now, project);
    if (untested.length) answer.untested = untested;
    return c.json(answer);
  });
}
