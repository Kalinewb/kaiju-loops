// The Plan's routes (docs/ARCHITECTURE.md section 6): goals in order, the queue of next tasks, and the ideas the owner
// typed. Every change is one line in the undo log, so one Undo takes all of it back, and the open screens are told.
// Priority is the order work is done in and severity is how bad a problem is: the queue shows the first and says so
// when the second moves a task ahead.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import type { Changed, ClosedGoal, Plan, PlanGoal, PlanIdea, PlanProject, QueueTask } from '../../shared/plan.ts';
import { compareTasks } from '../../shared/pick.ts';
import type { PickTask, Priority } from '../../shared/pick.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
// Loading this also registers the Undo of "Shape it".
import { readShape, shapeIntoTask } from '../engine/idea-shape.ts';
import { depsWait } from '../engine/open-deps.ts';
import { PAUSED_SHAPINGS_MAX, shapedTomorrow, shapesWhilePaused, shapingLimit } from '../engine/triage.ts';
import { readPin, writePin } from '../engine/pin.ts';
import { localTime } from '../engine/claim.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
// now.ts imports projectId from here: both sides use the other only inside functions.
import { awayWhy, LOOP_FIELDS, loopWhy, recorded } from './now.ts';
import type { LoopFields } from './now.ts';
import { projectOf } from './project-of.ts';
import type { EngineContext } from '../engine/context.ts';
import { projectLoopSql } from '../engine/project-loops.ts';
// Loading the Plan's routes also registers the one Undo for tasks, so a pin can be undone wherever they are loaded. That
// file does not import the routes back: the engine depends on no route.
import '../engine/task-undo.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';
import { jsonObject, optionalBody } from '../http/errors.ts';

// The shapes the routes answer live in shared/plan.ts, so the web app can use them; they are exported here too.
export type { Changed, ClosedGoal, Plan, PlanGoal, PlanIdea, PlanProject, QueueTask } from '../../shared/plan.ts';

const TITLE_MAX = 200;
const CLOSED_MAX = 50;

// ---------- reading ----------

function projects(db: DatabaseSync): PlanProject[] {
  return (db.prepare('SELECT id, name FROM projects ORDER BY name, id').all() as unknown as PlanProject[]).map((p) => ({ id: p.id, name: p.name }));
}

/** The project a caller names, by id or key. Nothing, or "all", means every project (null). */
export function projectId(db: DatabaseSync, named: unknown): string | null {
  if (named === undefined || named === null || named === '' || named === 'all') return null;
  if (typeof named !== 'string') throw refusal(404, 'refusal_project_gone');
  return projectOf(db, named);
}

interface GoalRow {
  id: string; project_id: string | null; rank: number; title: string; project: string | null;
  progress_tech: string | null; progress_plain: string | null; merged: number; total: number;
}

/** Every open goal, the most important first. */
function openGoals(db: DatabaseSync): GoalRow[] {
  return db.prepare(`SELECT g.id, g.project_id, g.rank, g.title, g.progress_tech, g.progress_plain, p.name AS project,
      (SELECT count(*) FROM tasks t WHERE t.goal_id=g.id AND t.stage='merged') AS merged,
      (SELECT count(*) FROM tasks t WHERE t.goal_id=g.id AND t.stage<>'dropped') AS total
    FROM goals g LEFT JOIN projects p ON p.id=g.project_id WHERE g.state='open' ORDER BY g.rank, g.created_at, g.id`).all() as unknown as GoalRow[];
}

/** A project's view holds its own goals and those of every project. */
const inScope = (scope: string | null) => (g: { project_id: string | null }) => scope === null || g.project_id === null || g.project_id === scope;

/** The goals marked done or dropped, the newest created first. */
function closedGoals(db: DatabaseSync, scope: string | null): ClosedGoal[] {
  const rows = db.prepare(`SELECT g.id, g.project_id, g.title, g.state, p.name AS project FROM goals g LEFT JOIN projects p ON p.id=g.project_id
    WHERE g.state IN ('done','dropped') ORDER BY g.created_at DESC, g.rowid DESC`).all() as unknown as (ClosedGoal & { project_id: string | null })[];
  return rows.filter(inScope(scope)).slice(0, CLOSED_MAX).map((g) => ({ id: g.id, title: g.title, project: g.project, state: g.state }));
}

/** The line under a goal: what was recorded, or else counted from its tasks. */
function progressOf(g: GoalRow): Words {
  if (g.progress_plain) return { tech: g.progress_tech ?? g.progress_plain, plain: g.progress_plain };
  if (g.total === 0) return { tech: 'no tasks serve this goal', plain: 'Not started' };
  return { tech: `${g.merged}/${g.total} tasks merged`, plain: `${g.merged} of ${g.total} ${g.total === 1 ? 'task' : 'tasks'} merged` };
}

interface TriageTask { assignee_owner: number; cause_code: string | null; cause_tech: string | null; cause_plain: string | null }

/** Who keeps a task in triage and why it waits, from its open wait. */
function triageTask(db: DatabaseSync, taskId: string): TriageTask {
  return db.prepare(`SELECT t.assignee_owner, ph.cause_code, ph.cause_tech, ph.cause_plain FROM tasks t
    LEFT JOIN phases ph ON ph.id=(SELECT id FROM phases WHERE task_id=t.id AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1)
    WHERE t.id=?`).get(taskId) as unknown as TriageTask;
}

/**
 * What to say about an idea's task when the plain "the product manager is shaping it" would not be true. Null when it is.
 *
 * A loop that was never started, a project still being set up and one of the sample data: nobody shapes it, so the words
 * for `code`, followed by the loop's own reason. A paused loop's idea is still shaped (shapesWhilePaused), and the words
 * say that its task is built once the loop runs, or that the day's limit puts it off. For a computer that is away: the
 * matching words that name it. A recorded reason of the task gives null, so that Plan shows that reason. An idea held by a
 * usage limit (shapingLimit), in a running or a paused loop, says so with the time.
 */
export function loopWaitNote(db: DatabaseSync, code: 'idea_saved_waiting' | 'idea_shape_waiting', project: string, params: { id: string; taskId?: string }, now: number): (Words & { code: string }) | null {
  // The loop whose limits shaping runs under: the maintenance loop when only that runs, else the Build loop.
  const loop = db.prepare(`SELECT ${LOOP_FIELDS} FROM projects p LEFT JOIN loops l ON l.id=${projectLoopSql('p.id')} LEFT JOIN machines m ON m.id=p.machine_id WHERE p.id=?`)
    .get(project) as unknown as LoopFields;
  const why = loopWhy(loop);
  const paused = why !== null && shapesWhilePaused(db, project);
  if (why && !paused) {
    const w = words(code, params);
    return { code: w.code, tech: `${w.tech}. ${why.tech}`, plain: `${w.plain} ${why.plain}` };
  }
  const saved = code === 'idea_saved_waiting';
  const say = (c: WordCode, extra: WordParams = {}) => {
    const w = words(c, { ...params, ...extra });
    return { code: w.code, tech: w.tech, plain: w.plain };
  };
  const task = triageTask(db, params.taskId!);
  // A paused project's idea waits for its computer as a running loop's does.
  if (awayWhy({ ...loop, ...task, ...(paused && { loop_state: 'running' }), stage: 'triage' }, now)) {
    return say(saved ? 'idea_saved_away' : 'idea_shape_away', {
      machineName: loop.machine_name ?? undefined, since: loop.machine_seen_at === null ? undefined : localTime(loop.machine_seen_at, now), paused,
    });
  }
  if (paused && shapedTomorrow(db, project, params.taskId!, now)) return say(saved ? 'idea_saved_tomorrow' : 'idea_shape_tomorrow', { max: PAUSED_SHAPINGS_MAX });
  if (task.cause_code && task.cause_code !== 'waiting_pm') return null;
  const limit = shapingLimit(db, { id: params.taskId!, project_id: project }, now);
  if (limit) return say(saved ? 'idea_saved_limit' : 'idea_shape_limit', { ...limit.phase.cause!.params, paused });
  if (!paused) return null;
  return say(saved ? 'idea_saved_paused' : 'idea_shape_paused');
}

/** The line under a shaping idea: that the owner keeps its task, when they do; else what loopWaitNote says, else the wait recorded for its task. */
function shapingStatus(db: DatabaseSync, ideaId: string, taskIds: string[], now: number): Words {
  const task = db.prepare("SELECT id, project_id FROM tasks WHERE source='idea' AND source_ref=? AND stage='triage' ORDER BY seq LIMIT 1").get(ideaId) as { id: string; project_id: string } | undefined;
  if (task && triageTask(db, task.id).assignee_owner) {
    const w = words('assign_owner');
    return { tech: w.tech, plain: w.plain };
  }
  const waits = task ? loopWaitNote(db, 'idea_shape_waiting', task.project_id, { id: ideaId, taskId: task.id }, now) : null;
  if (waits) return { tech: waits.tech, plain: waits.plain };
  const tech = `shaping · triage: ${taskIds.join(', ') || 'no task yet'}`;
  const cause = task ? triageTask(db, task.id) : null;
  const said = cause && cause.cause_code !== 'waiting_pm' ? recorded(cause.cause_code, cause.cause_tech, cause.cause_plain) : null;
  if (said) return { tech: `${tech} · ${said.tech}`, plain: said.plain };
  return { tech, plain: 'Waiting for the product manager to shape it. It joins the queue once it has its checks.' };
}

function ideas(db: DatabaseSync, scope: string | null, now: number): PlanIdea[] {
  const rows = db.prepare(`SELECT i.id, i.project_id, i.text, i.state, i.task_ids, p.name AS project FROM ideas i LEFT JOIN projects p ON p.id=i.project_id
    WHERE i.state IN ('new','shaping') ORDER BY i.created_at DESC, i.rowid DESC`).all() as unknown as { id: string; project_id: string | null; text: string; state: 'new' | 'shaping'; task_ids: string; project: string | null }[];
  return rows.filter(inScope(scope)).map((i) => ({
    id: i.id, text: i.text, project: i.project, projectId: i.project_id, state: i.state,
    status: i.state === 'shaping' ? shapingStatus(db, i.id, JSON.parse(i.task_ids) as string[], now) : null,
  }));
}

interface ReadyRow {
  id: string; title: string; kind: string; priority: Priority; severity: Priority | null; queue_pin: number; stage_since: number;
  goal_id: string | null; goal_title: string | null; goal_rank: number | null; project: string; priority_reason_tech: string | null; priority_reason_plain: string | null;
}

/** The ready tasks in the order they are taken (shared/pick.ts). Tasks the owner keeps for themselves are not in it. */
function readyInOrder(db: DatabaseSync, scope: string | null): ReadyRow[] {
  const rows = db.prepare(`SELECT t.id, t.title, t.kind, t.priority, t.severity, t.queue_pin, t.stage_since,
      g.id AS goal_id, g.title AS goal_title, g.rank AS goal_rank, p.name AS project, t.priority_reason_tech, t.priority_reason_plain
    FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN goals g ON g.id=t.goal_id
    WHERE t.stage='ready' AND t.assignee_owner=0 AND (? IS NULL OR t.project_id=?)`).all(scope, scope) as unknown as ReadyRow[];
  const pick = (t: ReadyRow): PickTask => ({
    id: t.id, title: t.title, kind: t.kind, priority: t.priority, severity: t.severity, queuePin: t.queue_pin, goalRank: t.goal_rank, files: [], solo: false, since: t.stage_since,
  });
  return rows.sort((a, b) => compareTasks(pick(a), pick(b)));
}

function whyHere(db: DatabaseSync, t: ReadyRow): Words | null {
  const deps = depsWait(db, t.id);
  const said = (code: string, params = {}): Words => { const w = words(code, params); return { tech: w.tech, plain: w.plain }; };
  if (deps) return said(deps.code, deps.params);
  if (t.kind === 'repair') return said('priority_repair');
  if (t.priority === 'critical') return said('priority_critical');
  if (t.severity === 'critical') return said('priority_critical', { by: 'severity' });
  if (t.queue_pin > 0) return said('priority_pinned');
  if (t.priority_reason_plain) return { tech: t.priority_reason_tech ?? t.priority_reason_plain, plain: t.priority_reason_plain };
  return t.goal_id ? said('priority_goal', { goal: t.goal_id, goalTitle: t.goal_title ?? '' }) : null;
}

const queue = (db: DatabaseSync, scope: string | null): QueueTask[] =>
  readyInOrder(db, scope).map((t) => ({ id: t.id, title: t.title, project: t.project, priority: t.priority, why: whyHere(db, t) }));

// ---------- Undo ----------
// Each row shape holds only what its change wrote, so undoing one thing never takes back a newer, unrelated one.

const GOAL_COLUMNS = ['project_id', 'title', 'state', 'progress_code', 'progress_tech', 'progress_plain', 'progress_plain_by', 'created_at'];
export const readGoal = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${GOAL_COLUMNS.join(', ')} FROM goals WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};
export const nextRank = (db: DatabaseSync): number => (db.prepare('SELECT coalesce(max(rank), 0) + 1 AS n FROM goals').get() as { n: number }).n;

/** Writes a goal's row as given: a new goal goes to the end of the list, and null removes it. */
export function writeGoal(db: DatabaseSync, id: string, row: Row | null): void {
  if (row === null) {
    // Removing it would quietly cut its tasks loose.
    if (db.prepare('SELECT 1 FROM tasks WHERE goal_id=?').get(id)) throw refusal(409, 'plan_goal_in_use');
    db.prepare('DELETE FROM goals WHERE id=?').run(id);
    return;
  }
  const values = GOAL_COLUMNS.map((c) => row[c] as SQLInputValue);
  if (readGoal(db, id)) db.prepare(`UPDATE goals SET ${GOAL_COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
  else db.prepare(`INSERT INTO goals (id, rank, ${GOAL_COLUMNS.join(', ')}) VALUES (?,?,${GOAL_COLUMNS.map(() => '?').join(',')})`).run(id, nextRank(db), ...values);
}
registerUndoable('goals', { topic: 'plan', read: readGoal, write: writeGoal });

// A move renumbers several goals, and one Undo must put all of them back: the row is { goal id: rank } and the row id
// lists the goals it holds.
function readRanks(db: DatabaseSync, ids: string): Row | null {
  const out: Row = {};
  for (const id of ids.split(',')) {
    const g = db.prepare('SELECT rank FROM goals WHERE id=?').get(id) as { rank: number } | undefined;
    if (!g) return null;
    out[id] = g.rank;
  }
  return out;
}
function writeRanks(db: DatabaseSync, row: Row): void {
  const put = db.prepare('UPDATE goals SET rank=? WHERE id=?');
  for (const [id, rank] of Object.entries(row)) put.run(Number(rank), id);
}
registerUndoable('goal_order', { topic: 'plan', read: readRanks, write: (db, _ids, row) => writeRanks(db, row!) });

const readIdeaState = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare('SELECT state FROM ideas WHERE id=?').get(id) as Row | undefined;
  return row ? { ...row } : null;
};
registerUndoable('ideas', {
  topic: 'plan',
  read: readIdeaState,
  write: (db, id, row) => { db.prepare('UPDATE ideas SET state=? WHERE id=?').run(String(row!.state), id); },
});

// ---------- the routes ----------

function goalTitle(v: unknown): string {
  const title = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!title) throw refusal(400, 'plan_goal_no_title');
  if (title.length > TITLE_MAX) throw refusal(400, 'plan_goal_title_long', { limit: TITLE_MAX });
  return title;
}

function openGoal(db: DatabaseSync, id: string): void {
  if (!db.prepare("SELECT 1 FROM goals WHERE id=? AND state='open'").get(id)) throw refusal(404, 'plan_no_goal');
}

function newIdea(db: DatabaseSync, id: string): { project_id: string | null; text: string; task_ids: string } {
  const idea = db.prepare('SELECT project_id, text, state, task_ids FROM ideas WHERE id=?').get(id) as { project_id: string | null; text: string; state: string; task_ids: string } | undefined;
  if (!idea) throw refusal(404, 'plan_no_idea');
  if (idea.state !== 'new') throw refusal(409, 'plan_idea_done');
  return idea;
}

export function planRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish' | 'now'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  /** Makes one change in a transaction, tells the screens once it is in, and names its undo line. */
  function change<T extends Changed>(c: Context<Env>, work: () => T, topic: 'plan' | 'tasks' = 'plan', status: 200 | 201 = 200) {
    const done = transaction(db, work);
    if (done.changeId) {
      ctx.publish({ topic: 'plan' });
      if (topic === 'tasks') ctx.publish({ topic });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done, status);
  }

  app.get('/api/plan', (c) => {
    const scope = projectId(db, c.req.query('project'));
    const goals: PlanGoal[] = openGoals(db).filter(inScope(scope)).map((g) => ({ id: g.id, title: g.title, project: g.project, progress: progressOf(g), merged: g.merged, total: g.total }));
    const closed = closedGoals(db, scope);
    return c.json({ goals, ideas: ideas(db, scope, ctx.now()), projects: projects(db), ...(closed.length && { closed }) } satisfies Plan);
  });

  app.get('/api/queue', (c) => c.json({ tasks: queue(db, projectId(db, c.req.query('project'))) }));

  // A new goal goes to the end of the list.
  app.post('/api/goals', async (c) => {
    const body = await jsonObject(c);
    const title = goalTitle(body.title);
    const id = randomUUID();
    return change(c, () => {
      db.prepare('INSERT INTO goals (id, project_id, rank, title, created_at) VALUES (?,?,?,?,?)').run(id, projectId(db, body.project), nextRank(db), title, ctx.now());
      const changeId = record(db, { ...by(c), table: 'goals', rowId: id, before: null, after: readGoal(db, id) });
      return { id, changeId, note: words('goal_added', { id }) };
    }, 'plan', 201);
  });

  app.patch('/api/goals/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    const close = body.title === undefined && (body.state === 'done' || body.state === 'dropped') ? body.state : null;
    const reopen = body.title === undefined && body.state === 'open';
    const title = close || reopen ? '' : goalTitle(body.title);
    return change(c, () => {
      if (reopen) {
        const before = readGoal(db, id);
        if (!before) throw refusal(404, 'plan_no_goal');
        // Nothing to open again: an open goal asked about without a title is a rename that lacks one.
        if (before.state === 'open') throw refusal(400, 'plan_goal_no_title');
        db.prepare("UPDATE goals SET state='open', rank=? WHERE id=?").run(nextRank(db), id);
        const changeId = record(db, { ...by(c), table: 'goals', rowId: id, before, after: readGoal(db, id) });
        return { changeId, note: words('goal_reopened', { id }) };
      }
      openGoal(db, id);
      const before = readGoal(db, id)!;
      if (close) {
        db.prepare('UPDATE goals SET state=? WHERE id=?').run(close, id);
        const changeId = record(db, { ...by(c), table: 'goals', rowId: id, before, after: readGoal(db, id) });
        return { changeId, note: words(close === 'done' ? 'goal_finished' : 'goal_dropped', { id }) };
      }
      if (before.title === title) return { changeId: null, note: words('goal_same_name', { id }) };
      db.prepare('UPDATE goals SET title=? WHERE id=?').run(title, id);
      const changeId = record(db, { ...by(c), table: 'goals', rowId: id, before, after: readGoal(db, id) });
      return { changeId, note: words('goal_renamed', { id }) };
    });
  });

  // Trades places with the neighbour the caller can see (`project` names their view).
  app.post('/api/goals/:id/move', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    const dir = body.dir;
    if (dir !== 'up' && dir !== 'down') throw refusal(400, 'plan_bad_direction');
    return change(c, () => {
      openGoal(db, id);
      const all = openGoals(db);
      const seen = all.filter(inScope(projectId(db, body.project)));
      const at = seen.findIndex((g) => g.id === id);
      if (at < 0) throw refusal(404, 'plan_no_goal');
      const other = seen[at + (dir === 'up' ? -1 : 1)];
      if (!other) {
        const end = dir === 'up' ? 'first' : 'last';
        return { changeId: null, note: words('goal_at_end', { id, end }) };
      }
      const order = all.map((g) => g.id);
      const a = order.indexOf(id), b = order.indexOf(other.id);
      [order[a], order[b]] = [order[b], order[a]];
      // Numbering them all again also sorts out goals that shared a rank.
      const moved = order.map((goal, i) => ({ goal, rank: i + 1 })).filter((m) => all.find((g) => g.id === m.goal)!.rank !== m.rank);
      const ids = moved.map((m) => m.goal).join(',');
      const before = readRanks(db, ids)!;
      writeRanks(db, Object.fromEntries(moved.map((m) => [m.goal, m.rank])));
      const changeId = record(db, { ...by(c), table: 'goal_order', rowId: ids, before, after: readRanks(db, ids) });
      return { changeId, note: words('goal_moved', { id, dir }) };
    });
  });

  app.post('/api/tasks/:id/top', async (c) => {
    const id = c.req.param('id');
    const body = await optionalBody(c);
    return change(c, () => {
      const scope = projectId(db, body.project);
      if (!readyInOrder(db, scope).some((t) => t.id === id)) throw refusal(409, 'plan_not_queued');
      const before = readPin(db, id)!;
      const { top } = db.prepare("SELECT coalesce(max(queue_pin), 0) AS top FROM tasks WHERE stage='ready' AND id<>?").get(id) as { top: number };
      if (Number(before.queue_pin) > top) return { changeId: null, note: words('task_already_top', { id }) };
      db.prepare('UPDATE tasks SET queue_pin=?, updated_at=? WHERE id=?').run(top + 1, ctx.now(), id);
      const changeId = record(db, { ...by(c), table: 'tasks', rowId: id, before, after: readPin(db, id) });
      // The pin only orders tasks of the same goal and priority, so say where it really landed.
      const place = readyInOrder(db, scope).findIndex((t) => t.id === id) + 1;
      return {
        changeId,
        note: place === 1
          ? words('task_top', { id, pin: top + 1 })
          : words('task_top_of_group', { id, pin: top + 1, place }),
      };
    }, 'tasks');
  });

  // The idea becomes a task for the product manager to shape: size, risk and checks, then the queue.
  app.post('/api/ideas/:id/shape', async (c) => {
    const id = c.req.param('id');
    const body = await optionalBody(c);
    return change(c, () => {
      const idea = newIdea(db, id);
      let target = idea.project_id ?? projectId(db, body.project);
      if (!target) {
        const all = projects(db);
        if (all.length !== 1) throw refusal(409, all.length ? 'plan_needs_project' : 'plan_no_projects');
        target = all[0].id;
      }
      const before = readShape(db, id);
      const taskId = shapeIntoTask(db, { id, ...idea }, target, ctx.now());
      const changeId = record(db, { ...by(c), table: 'idea_shape', rowId: id, before, after: readShape(db, id) });
      return {
        changeId,
        note: loopWaitNote(db, 'idea_shape_waiting', target, { id, taskId }, ctx.now()) ?? words('idea_shaping', { id, taskId }),
      };
    }, 'tasks');
  });

  app.post('/api/ideas/:id/drop', (c) => {
    const id = c.req.param('id');
    return change(c, () => {
      newIdea(db, id);
      const before = readIdeaState(db, id);
      db.prepare("UPDATE ideas SET state='dropped' WHERE id=?").run(id);
      const changeId = record(db, { ...by(c), table: 'ideas', rowId: id, before, after: readIdeaState(db, id) });
      return { changeId, note: words('idea_dropped', { id }) };
    });
  });
}
