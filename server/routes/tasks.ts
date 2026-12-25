// GET /api/tasks/:id: what a card's detail panel shows (shared/task-detail.ts). Reads only. Every line is worded in both
// ways: what the engine recorded, or the text for its code in shared/words.ts.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { Stage } from '../../shared/flow.ts';
import type { Words } from '../../shared/api.ts';
import type { Priority } from '../../shared/pick.ts';
import type { AssigneeChoice, AttemptLine, TaskDetail } from '../../shared/task-detail.ts';
import { tierWord } from '../../shared/setup-schema.ts';
import { isWordCode, words } from '../../shared/words.ts';
import type { EngineContext } from '../engine/context.ts';
import { refusal } from '../http/refusal.ts';
import type { Env } from '../http/guard.ts';
import { stuckAttemptsReader } from '../engine/stuck-attempts.ts';
import { taskStuckLimitsReader } from '../engine/stuck-limits.ts';
import { stoppedByOwner } from './task-start.ts';
import { recorded, say, stuckOf, taskLine, taskStatus } from './now.ts';

export const NO_SUCH_TASK = words('refusal_task_gone').plain;

interface Row {
  id: string; title: string; stage: Stage; priority: Priority; stage_since: number; project_id: string; project_name: string;
  assignee_person_id: string | null; assignee_owner: number; assign_mode: string;
  assign_code: string | null; assign_tech: string | null; assign_plain: string | null;
  merged_sha: string | null; cause_code: string | null; cause_tech: string | null; cause_plain: string | null; phase_since: number | null;
  fail_code: string | null; fail_tech: string | null; fail_plain: string | null; attempt_n: number | null;
}
interface AttemptRow {
  n: number; ended_at: number | null; started_at: number; outcome: string | null;
  fail_code: string | null; fail_tech: string | null; fail_plain: string | null;
}
interface PersonRow { id: string; name: string; template: string; model_tier: string }

/** "Attempt 2 · ..." in both wordings: what the attempt recorded, else the words for its outcome, else that it is still going. */
function attemptLine(a: AttemptRow): AttemptLine {
  const n = a.n;
  const failed = recorded(a.fail_code, a.fail_tech, a.fail_plain);
  if (failed) return { n, text: failed };
  if (a.outcome && isWordCode(a.outcome)) { const w = words(a.outcome, { n }); return { n, text: { tech: w.tech, plain: w.plain } }; }
  return { n, text: { tech: `attempt ${n} · ${a.ended_at ? 'ended' : 'working'}`, plain: a.ended_at ? `Attempt ${n} ended.` : `Attempt ${n} is being worked on.` } };
}

function assigneesOf(db: DatabaseSync, t: Row): AssigneeChoice[] {
  const people = db.prepare('SELECT id, name, template, model_tier FROM people WHERE project_id=? AND working=1 ORDER BY sort, rowid').all(t.project_id) as unknown as PersonRow[];
  return [
    { value: 'auto', label: { tech: 'Automatic (the lead decides)', plain: 'Automatic (the lead decides)' } },
    ...people.map((p) => {
      const word = tierWord(p.model_tier);
      return { value: p.id, label: { tech: `${p.template} · ${p.name} · ${p.model_tier}`, plain: word ? `${p.name} · ${word}` : p.name } };
    }),
    { value: 'owner', label: { tech: 'Me: the loop leaves it alone', plain: 'Me: the loop leaves it alone' } },
  ];
}

/** The line about the part of its own project's plan that the task builds, as that part reads now; null without a link. */
function partOf(db: DatabaseSync, t: Row): Words | null {
  const item = db.prepare(`SELECT i.id, i.text, i.slice, i.state FROM task_plan_items l JOIN plan_items i ON i.id=l.plan_item_id
    WHERE l.task_id=? AND i.project_id=?`).get(t.id, t.project_id) as { id: string; text: string; slice: number | null; state: string } | undefined;
  if (!item) return null;
  return say(item.state === 'dropped' ? 'task_plan_part_dropped' : 'task_plan_part', { id: item.id, text: item.text, slice: item.slice ?? undefined });
}

export function readTaskDetail(ctx: EngineContext, id: string): TaskDetail | null {
  const { db } = ctx;
  const t = db.prepare(`SELECT t.id, t.title, t.stage, t.priority, t.stage_since, t.project_id, p.name AS project_name, t.assignee_person_id, t.assignee_owner, t.assign_mode,
      t.assign_reason_code AS assign_code, t.assign_reason_tech AS assign_tech, t.assign_reason_plain AS assign_plain, t.merged_sha,
      ph.cause_code, ph.cause_tech, ph.cause_plain, ph.started_at AS phase_since,
      (SELECT max(n) FROM attempts WHERE task_id=t.id) AS attempt_n, a.fail_code, a.fail_tech, a.fail_plain
    FROM tasks t JOIN projects p ON p.id=t.project_id
      LEFT JOIN phases ph ON ph.id=(SELECT id FROM phases WHERE task_id=t.id AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1)
      LEFT JOIN attempts a ON a.id=(SELECT id FROM attempts WHERE task_id=t.id AND ended_at IS NOT NULL ORDER BY n DESC LIMIT 1)
    WHERE t.id=?`).get(id) as Row | undefined;
  if (!t) return null;
  const attempts = (db.prepare('SELECT n, started_at, ended_at, outcome, fail_code, fail_tech, fail_plain FROM attempts WHERE task_id=? ORDER BY n').all(id) as unknown as AttemptRow[]).map(attemptLine);
  const problem = t.stage === 'merged' ? null : recorded(t.fail_code, t.fail_tech, t.fail_plain);
  const stuck = stuckOf(db, stuckAttemptsReader(db), t, ctx.now(), taskStuckLimitsReader(db)(t.id));
  const line = taskLine(db, id, ctx.now(), problem);
  const reason = t.assignee_owner ? say('assign_owner')
    : recorded(t.assign_code, t.assign_tech, t.assign_plain)
      ?? { tech: 'not assigned yet', plain: 'Nobody has this task yet. The lead picks someone when it is its turn.' };
  const logJob = (db.prepare('SELECT id FROM jobs WHERE task_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(id) as { id: string } | undefined)?.id;
  const part = partOf(db, t);
  return {
    id: t.id, stage: t.stage, priority: t.priority, title: t.title, projectName: t.project_name, status: taskStatus(db, id, ctx.now())!,
    ...(line && { line }), ...(problem && { problem }), ...(stuck && { stuck }), attempts, assignees: assigneesOf(db, t),
    assigned: t.assignee_owner ? 'owner' : t.assign_mode === 'manual' && t.assignee_person_id ? t.assignee_person_id : 'auto',
    reason,
    ...(part && { part }),
    ...(logJob && { logJob }),
    ...(stoppedByOwner(db, id) && { canStart: true as const }),
  };
}

export function taskRoutes(app: Hono<Env>, ctx: EngineContext) {
  app.get('/api/tasks/:id', (c) => {
    const detail = readTaskDetail(ctx, c.req.param('id'));
    if (!detail) throw refusal(404, 'refusal_task_gone');
    return c.json(detail);
  });
}
