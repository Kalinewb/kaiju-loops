// The Plan's routes (docs/ARCHITECTURE.md section 6): goals in order, the queue of next tasks, and the ideas the owner
// typed. Every change is one line in the undo log, so one Undo takes all of it back, and the open screens are told.
// Priority is the order work is done in and severity is how bad a problem is: the queue shows the first and says so
// when the second moves a task ahead.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { PhaseSpec } from '../../shared/flow.ts';
import type { Words } from '../../shared/api.ts';
import type { Changed, Plan, PlanGoal, PlanIdea, PlanProject, QueueTask } from '../../shared/plan.ts';
import { compareTasks } from '../../shared/pick.ts';
import type { PickTask, Priority } from '../../shared/pick.ts';
import { words } from '../../shared/words.ts';
import { setPhase } from '../engine/apply.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
// Loading the Plan's routes also registers the one Undo for tasks, so a pin can be undone wherever they are loaded. That
// file imports this one back; neither uses the other at load time, only when an Undo runs.
import '../engine/task-undo.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject, optionalBody } from '../http/errors.ts';

// The shapes the routes answer live in shared/plan.ts, so the web app can use them; they are exported here too.
export type { Changed, Plan, PlanGoal, PlanIdea, PlanProject, QueueTask } from '../../shared/plan.ts';

const TITLE_MAX = 200;
const TASK_TITLE_MAX = 120;

const NO_GOAL = 'This goal is no longer on the plan. Nothing was changed.';
const NO_IDEA = 'This idea is no longer there. Nothing was changed.';
const IDEA_DONE = 'This idea was already shaped or dropped, so nothing was changed.';
const NOT_QUEUED = 'Only a task that is waiting in the queue can be moved to the top. Nothing was changed.';
const NEEDS_PROJECT = 'Choose which project this idea is for, then press "Shape it" again. Nothing was changed.';
const NO_PROJECTS = 'Add a project first, then press "Shape it" again. Nothing was changed.';
const GOAL_IN_USE = 'Tasks already serve this goal, so it was left on the plan. Nothing was changed.';
const WORK_STARTED = 'Work has already started on this idea, so it was left as it is. Nothing was changed.';
const CANNOT_RESTORE = 'This cannot be put back, because newer work has taken its place. Nothing was changed.';

/** A new task in triage waits for the product manager; the wait ends when the product manager takes it. */
export const WAITING_PM: PhaseSpec = { phase: 'waiting_start', cause: { code: 'waiting_pm', params: {} } };

const note = (code: string, tech: string, plain: string) => ({ code, tech, plain });

// ---------- reading ----------

function projects(db: DatabaseSync): PlanProject[] {
  return (db.prepare('SELECT id, name FROM projects ORDER BY name, id').all() as unknown as PlanProject[]).map((p) => ({ id: p.id, name: p.name }));
}

/** The project a caller names, by id or key. Nothing, or "all", means every project (null). */
function projectId(db: DatabaseSync, named: unknown): string | null {
  if (named === undefined || named === null || named === '' || named === 'all') return null;
  const row = typeof named === 'string' ? db.prepare('SELECT id FROM projects WHERE id=? OR key=? ORDER BY id=? DESC').get(named, named, named) as { id: string } | undefined : undefined;
  if (!row) throw new HttpError(404, 'This project is not in VibMngr any more. Choose another one.');
  return row.id;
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

/** The line under a goal: what was recorded, or else counted from its tasks. */
function progressOf(g: GoalRow): Words {
  if (g.progress_plain) return { tech: g.progress_tech ?? g.progress_plain, plain: g.progress_plain };
  if (g.total === 0) return { tech: 'no tasks serve this goal', plain: 'Not started' };
  return { tech: `${g.merged}/${g.total} tasks merged`, plain: `${g.merged} of ${g.total} ${g.total === 1 ? 'task' : 'tasks'} merged` };
}

function ideas(db: DatabaseSync, scope: string | null): PlanIdea[] {
  const rows = db.prepare(`SELECT i.id, i.project_id, i.text, i.state, i.task_ids, p.name AS project FROM ideas i LEFT JOIN projects p ON p.id=i.project_id
    WHERE i.state IN ('new','shaping') ORDER BY i.created_at DESC, i.rowid DESC`).all() as unknown as { id: string; project_id: string | null; text: string; state: 'new' | 'shaping'; task_ids: string; project: string | null }[];
  return rows.filter(inScope(scope)).map((i) => ({
    id: i.id, text: i.text, project: i.project, projectId: i.project_id, state: i.state,
    status: i.state === 'shaping'
      ? { tech: `shaping · triage: ${(JSON.parse(i.task_ids) as string[]).join(', ') || 'no task yet'}`, plain: 'Waiting for the product manager to shape it. It joins the queue once it has its checks.' }
      : null,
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
  const deps = db.prepare("SELECT d.dep_id FROM task_deps d JOIN tasks x ON x.id=d.dep_id WHERE d.task_id=? AND x.stage<>'merged' ORDER BY d.dep_id").all(t.id) as { dep_id: string }[];
  const said = (code: string, params = {}): Words => { const w = words(code, params); return { tech: w.tech, plain: w.plain }; };
  if (deps.length) return said('waiting_deps', { deps: deps.map((d) => d.dep_id).join(', '), count: deps.length });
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
const readGoal = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${GOAL_COLUMNS.join(', ')} FROM goals WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};
const nextRank = (db: DatabaseSync): number => (db.prepare('SELECT coalesce(max(rank), 0) + 1 AS n FROM goals').get() as { n: number }).n;

registerUndoable('goals', {
  topic: 'plan',
  read: readGoal,
  write(db, id, row) {
    if (row === null) {
      // Removing it would quietly cut its tasks loose.
      if (db.prepare('SELECT 1 FROM tasks WHERE goal_id=?').get(id)) throw new HttpError(409, GOAL_IN_USE);
      db.prepare('DELETE FROM goals WHERE id=?').run(id);
      return;
    }
    const values = GOAL_COLUMNS.map((c) => row[c] as SQLInputValue);
    if (readGoal(db, id)) db.prepare(`UPDATE goals SET ${GOAL_COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
    else db.prepare(`INSERT INTO goals (id, rank, ${GOAL_COLUMNS.join(', ')}) VALUES (?,?,${GOAL_COLUMNS.map(() => '?').join(',')})`).run(id, nextRank(db), ...values);
  },
});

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

// "Shape it" changes the idea and makes its task, so one line holds both.
function readShape(db: DatabaseSync, ideaId: string): Row | null {
  const idea = db.prepare('SELECT state, task_ids FROM ideas WHERE id=?').get(ideaId) as Row | undefined;
  if (!idea) return null;
  const task = db.prepare("SELECT * FROM tasks WHERE source='idea' AND source_ref=? ORDER BY seq LIMIT 1").get(ideaId) as Row | undefined;
  return { ...idea, task: task ? { ...task } : null };
}
function writeShape(db: DatabaseSync, ideaId: string, row: Row): void {
  const now = readShape(db, ideaId)!.task as Row | null;
  const then = row.task as Row | null;
  if (now && !then) {
    if (db.prepare('SELECT 1 FROM task_deps WHERE dep_id=? OR task_id=?').get(String(now.id), String(now.id))) throw new HttpError(409, WORK_STARTED);
    // Anything recorded about the task (a job, an attempt, an event) still points at it, and SQLite refuses.
    // The wait recorded when it was shaped goes with it; any other phase means work started, and the delete is refused.
    try {
      db.prepare("DELETE FROM phases WHERE task_id=? AND ended_at IS NULL AND cause_code='waiting_pm'").run(String(now.id));
      db.prepare('DELETE FROM tasks WHERE id=?').run(String(now.id));
    }
    catch { throw new HttpError(409, WORK_STARTED); }
  } else if (then && !now) {
    const columns = Object.keys(then);
    try {
      db.prepare(`INSERT INTO tasks (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((c) => then[c] as SQLInputValue));
      setPhase(db, { id: String(then.id), project_id: String(then.project_id) }, WAITING_PM, Date.now());
    } catch { throw new HttpError(409, CANNOT_RESTORE); }
  }
  db.prepare('UPDATE ideas SET state=?, task_ids=? WHERE id=?').run(String(row.state), String(row.task_ids), ideaId);
}
registerUndoable('idea_shape', { topic: 'plan', read: readShape, write: (db, id, row) => writeShape(db, id, row!) });

// "Move to the top" records only the pin, so one Undo takes back the move and never a newer change to the task. The
// one Undo for the 'tasks' table (server/engine/task-undo.ts) serves this shape and the full-row ones.
export const readPin = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare('SELECT queue_pin FROM tasks WHERE id=?').get(id) as Row | undefined;
  return row ? { ...row } : null;
};
export const writePin = (db: DatabaseSync, id: string, row: Row): void => {
  db.prepare('UPDATE tasks SET queue_pin=?, updated_at=? WHERE id=?').run(Number(row.queue_pin), Date.now(), id);
};

// ---------- the routes ----------

function goalTitle(v: unknown): string {
  const title = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!title) throw new HttpError(400, 'Write what the goal is. Nothing was changed.');
  if (title.length > TITLE_MAX) throw new HttpError(400, `A goal can be at most ${TITLE_MAX} characters. Make it shorter. Nothing was changed.`);
  return title;
}

function openGoal(db: DatabaseSync, id: string): void {
  if (!db.prepare("SELECT 1 FROM goals WHERE id=? AND state='open'").get(id)) throw new HttpError(404, NO_GOAL);
}

function newIdea(db: DatabaseSync, id: string): { project_id: string | null; text: string; task_ids: string } {
  const idea = db.prepare('SELECT project_id, text, state, task_ids FROM ideas WHERE id=?').get(id) as { project_id: string | null; text: string; state: string; task_ids: string } | undefined;
  if (!idea) throw new HttpError(404, NO_IDEA);
  if (idea.state !== 'new') throw new HttpError(409, IDEA_DONE);
  return idea;
}

/** The first line of an idea, short enough to be a task's title. The whole text stays in the task's description. */
function taskTitle(text: string): string {
  const line = text.trim().split('\n')[0].trim();
  return line.length <= TASK_TITLE_MAX ? line : `${line.slice(0, TASK_TITLE_MAX - 1).trimEnd()}…`;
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
    return c.json({ goals, ideas: ideas(db, scope), projects: projects(db) } satisfies Plan);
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
      return { id, changeId, note: note('goal_added', `goal ${id} added`, 'Goal added.') };
    }, 'plan', 201);
  });

  app.patch('/api/goals/:id', async (c) => {
    const id = c.req.param('id');
    const title = goalTitle((await jsonObject(c)).title);
    return change(c, () => {
      openGoal(db, id);
      const before = readGoal(db, id)!;
      if (before.title === title) return { changeId: null, note: note('goal_same_name', `goal ${id} already has that title`, 'The goal already has that name.') };
      db.prepare('UPDATE goals SET title=? WHERE id=?').run(title, id);
      const changeId = record(db, { ...by(c), table: 'goals', rowId: id, before, after: readGoal(db, id) });
      return { changeId, note: note('goal_renamed', `goal ${id} renamed`, 'Goal renamed.') };
    });
  });

  // Trades places with the neighbour the caller can see (`project` names their view).
  app.post('/api/goals/:id/move', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    const dir = body.dir;
    if (dir !== 'up' && dir !== 'down') throw new HttpError(400, 'Send "dir" as "up" or "down". Nothing was changed.');
    return change(c, () => {
      openGoal(db, id);
      const all = openGoals(db);
      const seen = all.filter(inScope(projectId(db, body.project)));
      const at = seen.findIndex((g) => g.id === id);
      if (at < 0) throw new HttpError(404, NO_GOAL);
      const other = seen[at + (dir === 'up' ? -1 : 1)];
      if (!other) {
        const end = dir === 'up' ? 'first' : 'last';
        return { changeId: null, note: note('goal_at_end', `goal ${id} is already ${end}`, `This goal is already ${end}.`) };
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
      return { changeId, note: note('goal_moved', `goal ${id} moved ${dir}`, `Goal moved ${dir}.`) };
    });
  });

  app.post('/api/tasks/:id/top', async (c) => {
    const id = c.req.param('id');
    const body = await optionalBody(c);
    return change(c, () => {
      const scope = projectId(db, body.project);
      if (!readyInOrder(db, scope).some((t) => t.id === id)) throw new HttpError(409, NOT_QUEUED);
      const before = readPin(db, id)!;
      const { top } = db.prepare("SELECT coalesce(max(queue_pin), 0) AS top FROM tasks WHERE stage='ready' AND id<>?").get(id) as { top: number };
      if (Number(before.queue_pin) > top) return { changeId: null, note: note('task_already_top', `${id} already has the highest queue_pin`, 'You already moved this one ahead. Repairs, Critical tasks, your goals and priority still come first.') };
      db.prepare('UPDATE tasks SET queue_pin=?, updated_at=? WHERE id=?').run(top + 1, ctx.now(), id);
      const changeId = record(db, { ...by(c), table: 'tasks', rowId: id, before, after: readPin(db, id) });
      // The pin only orders tasks of the same goal and priority, so say where it really landed.
      const place = readyInOrder(db, scope).findIndex((t) => t.id === id) + 1;
      return {
        changeId,
        note: place === 1
          ? note('task_top', `${id} queue_pin ${top + 1}: now first`, 'It is now first in the queue.')
          : note('task_top_of_group', `${id} queue_pin ${top + 1}: place ${place}, behind repair, critical, goal rank or priority`, `It is now number ${place} in the queue. Repairs, Critical tasks, your goals and priority still come first.`),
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
        if (all.length !== 1) throw new HttpError(409, all.length ? NEEDS_PROJECT : NO_PROJECTS);
        target = all[0].id;
      }
      const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(target) as { key: string };
      const { seq } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM tasks WHERE project_id=?').get(target) as { seq: number };
      const taskId = `${key}-${seq}`;
      const before = readShape(db, id);
      const now = ctx.now();
      db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, source, source_ref, stage, stage_since, created_at, updated_at) VALUES (?,?,?,?,?,'idea',?,'triage',?,?,?)")
        .run(taskId, target, seq, taskTitle(idea.text), idea.text, id, now, now, now);
      setPhase(db, { id: taskId, project_id: target }, WAITING_PM, now);
      db.prepare("UPDATE ideas SET state='shaping', task_ids=? WHERE id=?").run(JSON.stringify([...(JSON.parse(idea.task_ids) as string[]), taskId]), id);
      const changeId = record(db, { ...by(c), table: 'idea_shape', rowId: id, before, after: readShape(db, id) });
      return {
        changeId,
        note: note('idea_shaping', `idea ${id} shaping as ${taskId} (triage)`, 'The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.'),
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
      return { changeId, note: note('idea_dropped', `idea ${id} dropped`, 'Idea dropped.') };
    });
  });
}
