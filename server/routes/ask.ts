// GET /api/ask?q=waiting|merged|failed&since=&project= (docs/ARCHITECTURE.md section 6): the Ask box on Now. Reads only, answered from the tables.
// With a project, the whole answer is about that project alone; without one, about all of them.
// Every reason comes from what the engine recorded or from shared/words.ts, in both wordings.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { ASK_TASKS_MAX, failedLead, isAskQuestion, mergedLead, waitingLead } from '../../shared/ask.ts';
import type { AskAnswer, AskGroup, AskTask } from '../../shared/ask.ts';
import type { EngineContext } from '../engine/context.ts';
import { taskLoopSql } from '../engine/project-loops.ts';
import { FAILURES, FAILURE_CODE, FAILURE_FALLBACK } from '../insights.ts';
import { refusal } from '../http/refusal.ts';
import { words } from '../../shared/words.ts';
import type { Env } from '../http/guard.ts';
import { projectId } from './plan.ts';
import { namedIdle } from '../../shared/now-status.ts';
import { LOOP_FIELDS, MERGE_QUEUED, atWorkOf, awayWhy, boardTasks, ideaWhy, idleNamed, limitWhy, loopWhy, noMachineWhy, recorded, sampleStillWhy, say, splitWhy, startOfDay } from './now.ts';
import type { LoopFields } from './now.ts';

/** The plain text of `ask_bad_question`. */
export const BAD_QUESTION = words('ask_bad_question').plain;

interface Row extends LoopFields {
  id: string; title: string; stage: string; stage_since: number; assignee_owner: number; project_id: string; project_name: string;
  merge_queued: number; phase_since: number | null; cause_code: string | null; cause_tech: string | null; cause_plain: string | null;
}

/** For these the recorded texts differ only in the place in the queue, so they are grouped by code and worded without figures. */
const QUEUE_CODES = ['waiting_start', 'waiting_tests', 'waiting_review'] as const;

/** Every task that may be waiting, with its open phase and its loop. Which ones really wait is decided in `waits`. */
function candidates(db: DatabaseSync, project: string | null): Row[] {
  return db.prepare(`SELECT t.id, t.title, t.stage, t.stage_since, t.assignee_owner, t.project_id, p.name AS project_name, ${LOOP_FIELDS}, ${MERGE_QUEUED},
      ph.started_at AS phase_since, ph.cause_code, ph.cause_tech, ph.cause_plain
    FROM tasks t JOIN projects p ON p.id=t.project_id LEFT JOIN loops l ON l.id=${taskLoopSql('t')} LEFT JOIN machines m ON m.id=p.machine_id
      LEFT JOIN phases ph ON ph.id=(SELECT id FROM phases WHERE task_id=t.id AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1)
    WHERE t.stage IN ('triage','ready','building','tests','review','merging','held') AND (? IS NULL OR t.project_id=?)
    ORDER BY t.stage_since, t.id`).all(project, project) as unknown as Row[];
}

const causeOf = (t: Row) => recorded(t.cause_code, t.cause_tech, t.cause_plain);

/**
 * A ready task and a held one always wait. Work under way, or a task still being shaped, waits when a cause was recorded or
 * its computer is away (awayWhy), and a task being shaped also when no computer is chosen (noMachineWhy) or a usage limit
 * holds its shaping (limitWhy). A paused project's idea that still waits to be shaped always waits (ideaWhy).
 */
const waits = (db: DatabaseSync, t: Row, now: number) => t.stage === 'ready' || t.stage === 'held' || causeOf(t) !== null || awayWhy(t, now) !== null || noMachineWhy(t) !== null || limitWhy(db, t, now) !== null || ideaWhy(db, t, now) !== null;

/** The group a waiting task belongs to, and what the group says. First match wins. */
function reasonFor(db: DatabaseSync, t: Row, now: number): { key: string; text: Words; several?: (n: number) => Words; projectName: string | null } {
  // 1. The owner keeps it: one group over all projects.
  if (t.assignee_owner) return { key: 'owner', text: say('assign_owner'), projectName: null };
  // 2. It waits for a computer that is away: one group per project. A task that waits to be split is one of these while a
  // loop of its project runs; with none running, what splitWhy gives is the loop's reason (step 3).
  const split = splitWhy(db, t, now);
  const away = awayWhy(t, now) ?? (t.others_run && t.machine_id !== null ? split : null);
  if (away) return { key: `${t.project_id}|away`, text: away, projectName: t.project_name };
  // A paused project's idea is shaped all the same, so the pause is not why: one group per project and wording. The
  // technical wording holds ids, so it is no part of the key.
  const idea = ideaWhy(db, t, now);
  if (idea) return { key: `${t.project_id}|idea|${idea.plain}`, text: idea, projectName: t.project_name };
  // 3. A ready or triage task whose loop is not running or has no computer chosen, or a task whose split cannot begin for
  // one of those: the loop is why.
  const loop = t.stage === 'ready' || t.stage === 'triage' ? noMachineWhy(t) ?? loopWhy(t) : split;
  if (loop) return { key: `${t.project_id}|loop|${loop.plain}`, text: loop, projectName: t.project_name };
  // 4. A ready task of a sample project that no team works on: one group per project.
  const still = sampleStillWhy(db, t);
  if (still) return { key: `${t.project_id}|sample`, text: still, several: (n: number) => say('waiting_sample', { n }), projectName: t.project_name };
  // 5. A task being shaped that a usage limit holds: the group of those whose recorded wait is that limit.
  const limit = limitWhy(db, t, now);
  if (limit) return { key: `${t.project_id}|waiting_limit|${limit.plain}`, text: limit, projectName: t.project_name };
  // 6. What was recorded. A ready task with no open phase waits for its turn, a held one with no cause is held.
  const cause = causeOf(t);
  const code = t.cause_code ?? (t.stage === 'held' ? 'held' : t.stage === 'ready' ? 'waiting_start' : '');
  if ((QUEUE_CODES as readonly string[]).includes(code)) return { key: `${t.project_id}|${code}`, text: say(code as (typeof QUEUE_CODES)[number]), projectName: t.project_name };
  const text = cause ?? say(t.stage === 'held' ? 'held' : 'waiting_start');
  return { key: `${t.project_id}|${code}|${text.plain}`, text, projectName: t.project_name };
}

/** The waiting tasks in groups: largest first, then the longest waiting. Each group lists its longest waits first. */
function waitingGroups(db: DatabaseSync, now: number, project: string | null): AskGroup[] {
  const by = new Map<string, { text: Words; several?: (n: number) => Words; projectName: string | null; tasks: AskTask[] }>();
  for (const t of candidates(db, project).filter((t) => waits(db, t, now))) {
    const r = reasonFor(db, t, now);
    const g = by.get(r.key) ?? { text: r.text, several: r.several, projectName: r.projectName, tasks: [] };
    g.tasks.push({ id: t.id, title: t.title, projectName: t.project_name, at: t.phase_since ?? t.stage_since });
    by.set(r.key, g);
  }
  const groups = [...by.values()].map((g) => {
    const tasks = g.tasks.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    // A sentence about one task is said for the whole group when the group has more.
    const text = tasks.length > 1 && g.several ? g.several(tasks.length) : g.text;
    return { text, projectName: g.projectName, count: tasks.length, taskCount: tasks.length, tasks: tasks.slice(0, ASK_TASKS_MAX) } satisfies AskGroup;
  });
  return groups.sort((a, b) => b.count - a.count || a.tasks[0].at - b.tasks[0].at || (a.projectName ?? '').localeCompare(b.projectName ?? '') || a.text.plain.localeCompare(b.text.plain));
}

/** What merged today, as the board's "Merged today" column has it (stage merged, merged at or after the start of the day), one group per project. */
function mergedGroups(db: DatabaseSync, since: number, project: string | null): AskGroup[] {
  const rows = db.prepare(`SELECT t.id, t.title, t.merged_at AS at, t.project_id, p.name AS project_name FROM tasks t JOIN projects p ON p.id=t.project_id
    WHERE t.stage='merged' AND t.merged_at >= ? AND (? IS NULL OR t.project_id=?)
    ORDER BY t.merged_at DESC, t.id`).all(since, project, project) as unknown as { id: string; title: string; at: number; project_id: string; project_name: string }[];
  // By id, not by name: two projects may have the same name.
  const by = new Map<string, { projectName: string; tasks: AskTask[] }>();
  for (const r of rows) {
    const g = by.get(r.project_id) ?? { projectName: r.project_name, tasks: [] };
    g.tasks.push({ id: r.id, title: r.title, projectName: r.project_name, at: r.at });
    by.set(r.project_id, g);
  }
  return [...by.values()].map(({ projectName, tasks }) => ({
    text: { tech: 'merged', plain: 'Merged today.' }, projectName, count: tasks.length, taskCount: tasks.length, tasks: tasks.slice(0, ASK_TASKS_MAX),
  } satisfies AskGroup)).sort((a, b) => b.count - a.count || b.tasks[0].at - a.tasks[0].at || (a.projectName ?? '').localeCompare(b.projectName ?? ''));
}

/** The tries that failed today: counted, not merged, not put back for a red main line. Grouped as Insights names failures (FAILURE_CODE). */
function failedAnswer(db: DatabaseSync, since: number, project: string | null): { lead: Words; groups: AskGroup[] } {
  const rows = db.prepare(`SELECT a.task_id AS id, t.title, p.name AS projectName, a.ended_at AS at, ${FAILURE_CODE} AS code, t.stage
    FROM attempts a JOIN tasks t ON t.id=a.task_id JOIN projects p ON p.id=t.project_id
    WHERE a.counted=1 AND a.outcome<>'merged' AND a.outcome<>'requeued_red' AND a.ended_at >= ? AND (? IS NULL OR t.project_id=?)
    ORDER BY a.ended_at DESC, a.id`).all(since, project, project) as unknown as (AskTask & { code: string; stage: string })[];
  const by = new Map<string, { tries: number; tasks: Map<string, AskTask> }>();
  for (const r of rows) {
    const g = by.get(r.code) ?? { tries: 0, tasks: new Map<string, AskTask>() };
    g.tries++;
    if (!g.tasks.has(r.id)) g.tasks.set(r.id, { id: r.id, title: r.title, projectName: r.projectName, at: r.at, mergedSince: r.stage === 'merged' });
    by.set(r.code, g);
  }
  const groups = [...by.entries()].map(([code, g]) => {
    const tasks = [...g.tasks.values()]; // newest first, as read
    return { code, group: { text: FAILURES[code] ?? { tech: code, plain: FAILURE_FALLBACK }, projectName: null, count: g.tries, taskCount: tasks.length, tasks: tasks.slice(0, ASK_TASKS_MAX) } satisfies AskGroup };
  }).sort((a, b) => b.group.count - a.group.count || a.code.localeCompare(b.code)).map((x) => x.group);
  const all = new Map<string, boolean>();
  for (const r of rows) all.set(r.id, r.stage === 'merged');
  return { lead: failedLead(rows.length, all.size, [...all.values()].filter(Boolean).length), groups };
}

export function askRoutes(app: Hono<Env>, ctx: EngineContext) {
  app.get('/api/ask', (c) => {
    const { db } = ctx;
    const q = c.req.query('q');
    if (!isAskQuestion(q)) throw refusal(400, 'ask_bad_question');
    const since = startOfDay(c.req.query('since'));
    const project = projectId(db, c.req.query('project'));
    if (q === 'merged') {
      const groups = mergedGroups(db, since, project);
      return c.json({ q, lead: mergedLead(groups.reduce((n, g) => n + g.count, 0)), groups } satisfies AskAnswer);
    }
    if (q === 'failed') return c.json({ q, ...failedAnswer(db, since, project) } satisfies AskAnswer);
    const now = ctx.now();
    const groups = waitingGroups(db, now, project);
    const waiting = groups.reduce((n, g) => n + g.count, 0);
    // Nobody waiting and nobody at work: say why nobody is at work.
    const board = waiting === 0 ? boardTasks(db, since, project) : [];
    const why = waiting === 0 && atWorkOf(board) === 0 ? idleNamed(db, board, now, project) : null;
    const idle = why && namedIdle(why.idle, why.idleProject);
    return c.json({ q, lead: waitingLead(waiting, idle), groups } satisfies AskAnswer);
  });
}
