// GET /api/ask?q=waiting&since= (docs/ARCHITECTURE.md section 6): the Ask box on Now. Reads only, answered from the tables.
// Every reason comes from what the engine recorded or from shared/words.ts, in both wordings.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { ASK_TASKS_MAX, isAskQuestion, waitingLead } from '../../shared/ask.ts';
import type { AskAnswer, AskGroup, AskTask } from '../../shared/ask.ts';
import type { EngineContext } from '../engine/context.ts';
import { HttpError } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { LOOP_FIELDS, atWorkOf, boardTasks, idleWhy, loopWhy, recorded, say, startOfDay } from './now.ts';
import type { LoopFields } from './now.ts';

export const BAD_QUESTION = 'VibMngr can answer only one question so far: why tasks are waiting. Nothing was changed.';

interface Row extends LoopFields {
  id: string; title: string; stage: string; stage_since: number; assignee_owner: number; project_id: string; project_name: string;
  phase_since: number | null; cause_code: string | null; cause_tech: string | null; cause_plain: string | null;
}

/** For these the recorded texts differ only in the place in the queue, so they are grouped by code and worded without figures. */
const QUEUE_CODES = ['waiting_start', 'waiting_tests', 'waiting_review'] as const;

/** Every task that may be waiting, with its open phase and its loop. Which ones really wait is decided in `waits`. */
function candidates(db: DatabaseSync): Row[] {
  return db.prepare(`SELECT t.id, t.title, t.stage, t.stage_since, t.assignee_owner, t.project_id, p.name AS project_name, ${LOOP_FIELDS},
      ph.started_at AS phase_since, ph.cause_code, ph.cause_tech, ph.cause_plain
    FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN loops l ON l.project_id=t.project_id
      LEFT JOIN phases ph ON ph.id=(SELECT id FROM phases WHERE task_id=t.id AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1)
    WHERE t.stage IN ('triage','ready','building','tests','review','merging','held')
    ORDER BY t.stage_since, t.id`).all() as unknown as Row[];
}

const causeOf = (t: Row) => recorded(t.cause_code, t.cause_tech, t.cause_plain);

/** A ready task and a held one always wait. Work under way, or a task still being shaped, waits only when a cause was recorded. */
const waits = (t: Row) => t.stage === 'ready' || t.stage === 'held' || causeOf(t) !== null;

/** The group a waiting task belongs to, and what the group says. First match wins. */
function reasonFor(t: Row): { key: string; text: Words; projectName: string | null } {
  // 1. The owner keeps it: one group over all projects.
  if (t.assignee_owner) return { key: 'owner', text: say('assign_owner'), projectName: null };
  // 2. A ready or triage task whose loop is not running: the loop is why.
  const loop = t.stage === 'ready' || t.stage === 'triage' ? loopWhy(t) : null;
  if (loop) return { key: `${t.project_id}|loop|${loop.plain}`, text: loop, projectName: t.project_name };
  // 3. What was recorded. A ready task with no open phase waits for its turn, a held one with no cause is held.
  const cause = causeOf(t);
  const code = t.cause_code ?? (t.stage === 'held' ? 'held' : t.stage === 'ready' ? 'waiting_start' : '');
  if ((QUEUE_CODES as readonly string[]).includes(code)) return { key: `${t.project_id}|${code}`, text: say(code as (typeof QUEUE_CODES)[number]), projectName: t.project_name };
  const text = cause ?? say(t.stage === 'held' ? 'held' : 'waiting_start');
  return { key: `${t.project_id}|${code}|${text.plain}`, text, projectName: t.project_name };
}

/** The waiting tasks in groups: largest first, then the longest waiting. Each group lists its longest waits first. */
function waitingGroups(db: DatabaseSync): AskGroup[] {
  const by = new Map<string, { text: Words; projectName: string | null; tasks: AskTask[] }>();
  for (const t of candidates(db).filter(waits)) {
    const r = reasonFor(t);
    const g = by.get(r.key) ?? { text: r.text, projectName: r.projectName, tasks: [] };
    g.tasks.push({ id: t.id, title: t.title, projectName: t.project_name, at: t.phase_since ?? t.stage_since });
    by.set(r.key, g);
  }
  const groups = [...by.values()].map((g) => {
    const tasks = g.tasks.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    return { text: g.text, projectName: g.projectName, count: tasks.length, taskCount: tasks.length, tasks: tasks.slice(0, ASK_TASKS_MAX) } satisfies AskGroup;
  });
  return groups.sort((a, b) => b.count - a.count || a.tasks[0].at - b.tasks[0].at || (a.projectName ?? '').localeCompare(b.projectName ?? '') || a.text.plain.localeCompare(b.text.plain));
}

export function askRoutes(app: Hono<Env>, ctx: EngineContext) {
  app.get('/api/ask', (c) => {
    const { db } = ctx;
    const q = c.req.query('q');
    if (!isAskQuestion(q)) throw new HttpError(400, BAD_QUESTION);
    const since = startOfDay(c.req.query('since'));
    const groups = waitingGroups(db);
    const waiting = groups.reduce((n, g) => n + g.count, 0);
    // Nobody waiting and nobody at work: say why nobody is at work.
    const board = waiting === 0 ? boardTasks(db, since) : [];
    const idle = waiting === 0 && atWorkOf(board) === 0 ? idleWhy(db, board) : null;
    return c.json({ q, lead: waitingLead(waiting, idle), groups } satisfies AskAnswer);
  });
}
