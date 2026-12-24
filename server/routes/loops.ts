// The loops routes: one entry per project with the loop's state and why, and start and stop. A change stores its reason
// (code, tech, plain), writes one undo line, and tells the open screens. Starting a running loop or stopping a stopped
// one changes nothing and leaves no line. Stop does not touch started tasks: while the project has any task building, in
// tests, in review or merging, Stop writes 'stopping' (the loop finishes them and starts nothing new) and the engine
// writes 'stopped' when the last one has left those stages (server/engine/apply.ts, settleStoppingLoop). Stop on a
// 'stopping' loop writes 'stopped' at once, the owner's way out (a loop finishing on its date keeps that reason); Start on
// a 'stopping' loop moves it back to running.
// A running or stopping loop whose machine is asleep answers that its computer is away, since no task of it can move until
// the computer is back; the stored reason is not changed.
// A running loop of a sample project that stands still (server/engine/sample-projects.ts) answers that no team works on
// it, with no gradual start, since its tasks never move; the stored reason is not changed either.
// A running loop whose project has no computer chosen says that no work can start, with no gradual start; here too the
// stored reason is not changed.
// A stopping loop whose started tasks all wait for the AI plan's limit or pace says that and until when, after the two
// cases above (startedHeld); the stored reason is not changed.
// The loop these addresses show and change is the project's Build loop, the row whose id is the project's id (migration 10).
// All of a project's loops are listed and changed in server/routes/project-loops.ts, which shares the start and stop
// (moveLoop) and the reason (currentReason) below.
import type { DatabaseSync } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import type { LoopEntry, LoopState, LoopsAnswer } from '../../shared/loops.ts';
import { SETUP } from '../../shared/setup-schema.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { ChangeInput, Row } from '../changes.ts';
import { transaction } from '../db.ts';
import { localTime, loopRamp } from '../engine/claim.ts';
import { PLAN_WAITS, hasStartedTask, settleStoppingLoop } from '../engine/apply.ts';
import { builtBySql } from '../engine/project-loops.ts';
import { standsStill } from '../engine/sample-projects.ts';
import type { EngineContext } from '../engine/context.ts';
import { startNote } from '../engine/start-job.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

export interface LoopRow {
  id: string; name: string; stage: LoopEntry['stage']; setup_state: LoopEntry['setup_state']; machine_id: string | null;
  machine: string | null; state: LoopState | null; engineers_max: number | null;
  code: string | null; tech: string | null; plain: string | null;
  goal?: string | null; preset?: string | null; started_at?: number | null;
  /** How many engineers the project's machine takes at once; null or absent when there is no machine to limit them. */
  engineer_slots?: number | null;
  machine_state?: string | null;
  machine_seen_at?: number | null;
}

const SELECT = `SELECT p.id, p.name, p.stage, p.setup_state, p.machine_id, m.name AS machine, m.engineer_slots, m.state AS machine_state, m.last_seen_at AS machine_seen_at, l.state, l.engineers_max,
  l.state_reason_code AS code, l.state_reason_tech AS tech, l.state_reason_plain AS plain,
  l.goal AS goal, l.started_at AS started_at, pr.name AS preset
  FROM projects p LEFT JOIN loops l ON l.id=p.id LEFT JOIN presets pr ON pr.id=l.preset_id LEFT JOIN machines m ON m.id=p.machine_id`;

type Capacity = Pick<LoopRow, 'engineers_max' | 'engineer_slots'>;

/** How many engineers may work: the loop's own count, or the machine's slots when they are fewer (`slots` is then set). */
function capacity(r: Capacity): { max: number | undefined; slots: number | undefined } {
  const own = r.engineers_max ?? undefined;
  const slots = r.engineer_slots ?? undefined;
  return own !== undefined && slots !== undefined && slots < own ? { max: slots, slots } : { max: own, slots: undefined };
}

/** The reasons that say a loop can be started. Without a computer it cannot. */
const SAYS_STARTABLE = ['loop_stopped_ready', 'loop_stopped_owner', 'loop_waits_release'];

type Reasoned = Capacity & Pick<LoopRow, 'setup_state' | 'machine_id' | 'code' | 'tech' | 'plain'>;

/** What a loop says about itself. Shared with Now and Ask, so a task's card and the answer give the same reason for a loop that is not running. */
export function reasonOf(r: Reasoned, state: LoopState) {
  if (state === 'running' && r.machine_id === null) return words('loop_running_no_machine');
  const own = ownReason(r, state);
  const idle = state !== 'running' && state !== 'stopping';
  return idle && r.setup_state === 'ready' && r.machine_id === null && SAYS_STARTABLE.includes(own.code) ? words('loop_no_machine') : own;
}

/** The reason from the loop's state and what is stored, before the computer is looked at. */
function ownReason(r: Reasoned, state: LoopState) {
  // Setup finished, loop never started: it is ready, whatever the stored reason says.
  if (state === 'setting_up' && r.setup_state === 'ready') return words('loop_stopped_ready');
  // A loop added to a project that is still being set up is stored as ready, but cannot be started yet.
  if (r.setup_state !== 'ready' && r.code === 'loop_stopped_ready') return words('loop_setting_up');
  // Always worded afresh: the machine's slots may have changed since Start, and older stored texts counted them as at work.
  if (state === 'running') return words('loop_running', capacity(r));
  if (r.code && r.tech && r.plain) return { code: r.code, tech: r.tech, plain: r.plain };
  if (r.code) return words(r.code, { engineers: r.engineers_max ?? undefined });
  if (state === 'stopping') return words('loop_stopping');
  if (state === 'stopped') return words('loop_stopped_ready');
  return words('loop_setting_up');
}

/**
 * Whether every started task of these loops (those hasStartedTask looks at) waits for the AI plan's limit or pace: the
 * recorded words of the one that has waited longest, else null. Null too when there is no started task.
 */
export function startedHeld(db: DatabaseSync, loops: { id: string; project_id: string }[]): { why: string; whyTech: string } | null {
  const read = db.prepare(`SELECT ph.cause_tech AS whyTech, ph.cause_plain AS why, ph.started_at AS since FROM tasks t
    LEFT JOIN phases ph ON ph.task_id=t.id AND ph.ended_at IS NULL AND ph.cause_code IN ${PLAN_WAITS}
    WHERE t.project_id=? AND t.stage IN ('building','tests','review','merging') AND ${builtBySql('t')}=?`);
  const rows = loops.filter((l) => !standsStill(db, l.project_id))
    .flatMap((l) => read.all(l.project_id, l.id) as { why: string | null; whyTech: string | null; since: number | null }[]);
  if (!rows.length || rows.some((r) => r.since === null)) return null;
  const [first] = rows.sort((a, b) => a.since! - b.since!);
  return { why: first.why!, whyTech: first.whyTech! };
}

/**
 * The reason a loop gives now: reasonOf, or what no stored reason can say (a sample project stands still, the computer is
 * away, a stopping loop's started tasks all wait for the AI plan). `atWork`
 * is true when the loop runs and its project neither stands still nor has its computer away, so its gradual start applies.
 */
export function currentReason(
  ctx: Pick<EngineContext, 'db' | 'now'>,
  r: Reasoned & Pick<LoopRow, 'id' | 'machine' | 'machine_state' | 'machine_seen_at'>,
  projectId: string,
  state: LoopState,
) {
  const still = state === 'running' && standsStill(ctx.db, projectId);
  const away = (state === 'running' || state === 'stopping') && !still && r.machine_state === 'asleep';
  const held = state === 'stopping' && !away ? startedHeld(ctx.db, [{ id: r.id, project_id: projectId }]) : null;
  const reason = still ? words('loop_sample_still') : held ? words('loop_stopping_held', held) : away
    ? words(state === 'stopping' ? 'loop_stopping_away' : 'loop_machine_away',
      { machineName: r.machine ?? undefined, since: r.machine_seen_at == null ? undefined : localTime(r.machine_seen_at, ctx.now()) })
    : reasonOf(r, state);
  return { reason, atWork: state === 'running' && !still && !away };
}

const GOALS = SETUP.loop.fields.find((f) => f.key === 'goal')?.options ?? [];

function entry(r: LoopRow, ctx: Pick<EngineContext, 'db' | 'now'>): LoopEntry {
  const state = r.state ?? 'setting_up';
  const goal = r.goal ? GOALS.find((o) => o.value === r.goal)?.label : undefined;
  const max = capacity(r).max ?? 0;
  const { reason, atWork } = currentReason(ctx, r, r.id, state);
  // With no computer chosen nobody is brought in, so there is no gradual start to tell of.
  const decision = atWork && r.machine_id !== null ? loopRamp(ctx, { engineers_max: max, goal: r.goal ?? '', started_at: r.started_at ?? null }) : null;
  const p = decision?.reason.params;
  const ramp = decision && decision.reason.code === 'ramp_growing' && decision.nextAt !== undefined && p
    ? words('ramp_growing', { allowed: p.allowed, max: p.max, step: p.step, next: timeOfDay(decision.nextAt) }) as Words & { code: 'ramp_growing' }
    : undefined;
  const note = r.setup_state === 'ready' && state === 'setting_up' ? startNote(ctx.db, r.id) : undefined;
  return {
    preset: r.preset ?? null, ...(goal ? { goal } : {}),
    project_id: r.id, name: r.name, stage: r.stage, setup_state: r.setup_state, state,
    engineers_max: r.engineers_max ?? 0, machine: r.machine, reason,
    ...(ramp ? { ramp } : {}),
    ...(note ? { start_note: note } : {}),
  };
}

// ---------- Undo: the state, its reason and the start time ----------

const REASON = ['state', 'state_reason_code', 'state_reason_tech', 'state_reason_plain', 'state_reason_plain_by'] as const;

/**
 * The loop as Undo sees it: the state, its reason and, since Start writes it, the start time. A line recorded before the
 * start time was part of it has no started_at key in its `after`; it is read in that same shape, so it still undoes.
 */
function readLoop(db: DatabaseSync, id: string, recorded?: Row | null): Row | null {
  const cols = recorded && !('started_at' in recorded) ? [...REASON] : [...REASON, 'started_at'];
  const row = (db.prepare(`SELECT ${cols.join(', ')} FROM loops WHERE id=?`).get(id) as Row | undefined) ?? null;
  // A Start of Build that also started the team's checking loops holds them in its line under `team`.
  const team = recorded?.team as Record<string, Row> | undefined;
  return row && team ? { ...row, team: Object.fromEntries(Object.entries(team).map(([other, was]) => [other, readLoop(db, other, was)])) } : row;
}
/**
 * A checking loop finishes no tasks, and the engine settles only loops that do, so one that was made a checking loop since
 * would stay 'stopping' for good. It is stopped at once, as the engine words it: a finished loop keeps its reason.
 */
function halted(row: Row): Row {
  if (row.state_reason_code === 'loop_finished') return { ...row, state: 'stopped' };
  const w = words('loop_stopped_owner');
  return { ...row, state: 'stopped', state_reason_code: w.code, state_reason_tech: w.tech, state_reason_plain: w.plain, state_reason_plain_by: 'template' };
}

/** Puts the row back; the start time only when the row carries it, so an older line leaves it as it is. */
function writeLoop(db: DatabaseSync, id: string, row: Row | null): void {
  const loop = db.prepare('SELECT project_id, job FROM loops WHERE id=?').get(id) as { project_id: string; job: string } | undefined;
  if (row === null || !loop) throw refusal(409, 'loops_no_loop_row');
  const to = loop.job === 'check' && row.state === 'stopping' ? halted(row) : row;
  const cols: string[] = [...REASON, ...('started_at' in row ? ['started_at'] : [])];
  db.prepare(`UPDATE loops SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=?`)
    .run(...cols.map((c) => (to[c] ?? null) as string | number | null), id);
  for (const [other, was] of Object.entries((row.team ?? {}) as Record<string, Row>)) writeLoop(db, other, was);
  // Put back to 'stopping' after its last started task ended: no task is left to move it on, so it is stopped now.
  settleStoppingLoop(db, loop.project_id);
}
registerUndoable('loops', { topic: 'loops', read: readLoop, write: writeLoop });

/**
 * Moves one loop to where the owner asks, with its reason, unless it is there already (then null, and no undo line). The
 * project is read from the loop's stored row. A start needs a finished setup and a chosen computer; a stop while the loop's
 * own tasks run writes 'stopping', and a second stop ends it at once. Returns the id of the undo line. Call inside a transaction.
 */
export function moveLoop(db: DatabaseSync, now: number, loopId: string, ask: 'running' | 'stopped', by: Pick<ChangeInput, 'actor' | 'via'>): string | null {
  const loop = db.prepare(`SELECT l.project_id, l.engineers_max, p.setup_state, p.machine_id, m.engineer_slots FROM loops l
    JOIN projects p ON p.id=l.project_id LEFT JOIN machines m ON m.id=p.machine_id WHERE l.id=?`).get(loopId) as
    Capacity & { project_id: string; setup_state: string; machine_id: string | null } | undefined;
  if (!loop) throw refusal(404, 'loop_gone');
  if (ask === 'running') {
    if (loop.setup_state !== 'ready') throw refusal(400, 'loops_not_set_up');
    if (!loop.machine_id) throw refusal(400, 'loops_no_machine');
  }
  const before = readLoop(db, loopId)!;
  // A loop still being set up is not running, so there is nothing to stop.
  if (before.state === ask || (ask === 'stopped' && before.state === 'setting_up')) return null;
  // Stopping a running loop that still has started tasks only stops it taking more; stopping a stopping one ends it now.
  const to = ask === 'stopped' && before.state === 'running' && hasStartedTask(db, loop.project_id, loopId) ? 'stopping' : ask;
  const w = to === 'running' ? words('loop_running', capacity(loop))
    : to === 'stopping' ? words('loop_stopping') : words('loop_stopped_owner');
  // A second Stop of a loop whose Finish-by date came moves only the state: the date did end it, and the next Start of a
  // Build looks at that reason to start the team's checking loops again.
  const dated = to === 'stopped' && before.state_reason_code === 'loop_finished';
  // Only a real move to 'running' (a Start that changed something) writes the start time; Stop leaves it as it was.
  const set = db.prepare(`UPDATE loops SET state=?, state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template'${to === 'running' ? ', started_at=?' : ''} WHERE id=?`);
  // The checking loops the team came with have never run either, so the first Start of Build starts them too. The same for
  // a Start of a Build that finished on its date: they finished with it. Otherwise each is paused and started on its own.
  const withTeam = to === 'running' && loopId === loop.project_id;
  const theirs = !withTeam ? null : before.state === 'setting_up' ? "state='setting_up'"
    : before.state_reason_code === 'loop_finished' ? "state='stopped' AND state_reason_code='loop_finished'" : null;
  const team = theirs
    ? (db.prepare(`SELECT id FROM loops WHERE project_id=? AND of_team=1 AND ${theirs} ORDER BY sort, id`).all(loopId) as { id: string }[]).map((l) => l.id)
    : [];
  const sides = () => Object.fromEntries(team.map((id) => [id, readLoop(db, id)]));
  const was = team.length ? { ...before, team: sides() } : before;
  if (dated) db.prepare("UPDATE loops SET state='stopped' WHERE id=?").run(loopId);
  else for (const id of [loopId, ...team]) set.run(to, w.code, w.tech, w.plain, ...(to === 'running' ? [now] : []), id);
  const after = readLoop(db, loopId)!;
  return record(db, { ...by, table: 'loops', rowId: loopId, before: was, after: team.length ? { ...after, team: sides() } : after });
}

export function loopRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish' | 'now'>): void {
  const { db } = ctx;
  const find = (id: string): LoopRow => {
    const row = db.prepare(`${SELECT} WHERE p.id=?`).get(id) as LoopRow | undefined;
    if (!row) throw refusal(404, 'refusal_project_gone');
    return row;
  };

  app.get('/api/loops', (c) => {
    const rows = db.prepare(`${SELECT} ORDER BY p.created_at, p.rowid`).all() as unknown as LoopRow[];
    return c.json({ loops: rows.map((r) => entry(r, ctx)) } satisfies LoopsAnswer);
  });

  /** Moves the project's Build loop, making its row first when the project has none yet. */
  function move(c: Context<Env>, ask: 'running' | 'stopped') {
    const id = c.req.param('project')!;
    const done = transaction(db, () => {
      find(id);
      // Taken back with the rest of the transaction when the move is refused.
      db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run(id);
      return moveLoop(db, ctx.now(), id, ask, { actor: c.get('actor'), via: c.get('via') });
    });
    if (done) { ctx.publish({ topic: 'loops' }); c.header('X-Change-Id', done); }
    return c.json(entry(find(id), ctx));
  }

  app.post('/api/loops/:project/start', (c) => move(c, 'running'));
  app.post('/api/loops/:project/stop', (c) => move(c, 'stopped'));
}
