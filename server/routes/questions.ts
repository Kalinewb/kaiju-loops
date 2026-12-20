// The questions the owner is asked ("Needs you"): list the open ones, answer one with a choice, or dismiss it
// (docs/ARCHITECTURE.md section 6). Answers the server can act on are `retry` (a held task goes back in the queue),
// `drop` (the task is dropped) and `dismiss`; any other choice is recorded on the question for whoever asked.
// Each change is one line in the undo log, and Undo puts back the question and, when it moved, its task.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import type { QuestionSpec } from '../../shared/flow.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { inTransaction, setPhase } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { HttpError, jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';

export type QuestionKind = QuestionSpec['kind'];
export type QuestionChoice = QuestionSpec['choices'][number];

/** One open question, as GET /api/questions sends it. */
export interface OpenQuestion {
  id: string;
  kind: QuestionKind;
  /** The project's name, when the question belongs to one. */
  project: string | null;
  taskId: string | null;
  taskTitle: string | null;
  /** What stands still until this is answered. */
  blocks: string | null;
  body: Words;
  choices: QuestionChoice[];
  /** False while a task is on hold for this question: without the question nothing could release it. */
  canDismiss: boolean;
}

export const NOT_THERE = 'That question is not there any more, so nothing was changed. Reload the page to see what needs you.';
export const ALREADY_ANSWERED = 'This question was already answered, so nothing was changed.';
export const ALREADY_DISMISSED = 'This question was already dismissed, so nothing was changed.';
export const NO_CHOICE = 'No answer was sent, so nothing was changed. Use one of the buttons on the question.';
export const WRONG_CHOICE = 'That is not one of the answers to this question, so nothing was changed. Use one of the buttons on the question.';
export const HOLDS_TASK = 'A task is on hold until you answer this, so it cannot be dismissed. Nothing was changed. Choose one of the answers instead.';

interface QuestionRow {
  id: string; kind: QuestionKind; task_id: string | null; blocks_text: string | null; choices: string; state: 'open' | 'answered' | 'dismissed';
  body_code: string | null; body_tech: string | null; body_plain: string | null;
  project_key: string | null; project_name: string | null; task_title: string | null; task_stage: string | null;
}

const SELECT = `SELECT q.*, p.key AS project_key, p.name AS project_name, t.title AS task_title, t.stage AS task_stage
  FROM questions q LEFT JOIN projects p ON p.id = q.project_id LEFT JOIN tasks t ON t.id = q.task_id`;

const choicesOf = (q: QuestionRow) => JSON.parse(q.choices) as QuestionChoice[];
/** The task is on hold, and one of this question's answers is what releases it. */
const holdsTask = (q: QuestionRow) => q.task_stage === 'held' && choicesOf(q).some((c) => c.action === 'retry' || c.action === 'drop');

function view(q: QuestionRow): OpenQuestion {
  return {
    id: q.id, kind: q.kind, project: q.project_name, taskId: q.task_id, taskTitle: q.task_title, blocks: q.blocks_text,
    body: { tech: q.body_tech ?? q.body_code ?? 'question without a recorded text', plain: q.body_plain ?? 'Something is waiting for your answer.' },
    choices: choicesOf(q), canDismiss: !holdsTask(q),
  };
}

// ---------- Undo ----------
// The row id is the question's id, followed by "/<task id>" when the change also moved that task. Only then is the
// task part of the row, so later work on a task that was left alone never stands in the way of an Undo.

function readRow(db: DatabaseSync, rowId: string): Row | null {
  const [id, taskId] = rowId.split('/');
  const q = db.prepare('SELECT state, answer, answered_at FROM questions WHERE id=?').get(id);
  if (!q) return null;
  if (!taskId) return { ...q };
  return { ...q, task: { ...db.prepare('SELECT stage, stage_since FROM tasks WHERE id=?').get(taskId) } };
}

/** Puts the task's open wait in line with the stage it was moved to. */
function phaseFor(db: DatabaseSync, task: { id: string; project_id: string }, stage: string, now: number) {
  if (stage === 'ready') setPhase(db, task, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, now);
  else if (stage !== 'held') setPhase(db, task, null, now);
  else {
    // Back on hold: with the cause it was held for, which the earlier phase still records.
    setPhase(db, task, null, now);
    const copied = db.prepare(`INSERT INTO phases (id, task_id, attempt_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at)
      SELECT ?, task_id, attempt_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, ? FROM phases
      WHERE task_id=? AND phase='held' ORDER BY started_at DESC, rowid DESC LIMIT 1`).run(randomUUID(), now, task.id);
    if (!copied.changes) setPhase(db, task, { phase: 'held', cause: { code: 'held', params: {} } }, now);
  }
}

function moveTask(db: DatabaseSync, taskId: string, stage: string, stageSince: number, now: number) {
  const task = db.prepare('SELECT id, project_id FROM tasks WHERE id=?').get(taskId) as { id: string; project_id: string };
  db.prepare('UPDATE tasks SET stage=?, stage_since=?, updated_at=? WHERE id=?').run(stage, stageSince, now, taskId);
  phaseFor(db, task, stage, now);
}

registerUndoable('questions', {
  topic: 'questions',
  read: readRow,
  write(db, rowId, row) {
    const [id, taskId] = rowId.split('/');
    // A question is never made or removed here, so there is always a row to put back.
    const r = row as { state: string; answer: string | null; answered_at: number | null; task?: { stage: string; stage_since: number } };
    db.prepare('UPDATE questions SET state=?, answer=?, answered_at=? WHERE id=?').run(r.state, r.answer, r.answered_at, id);
    if (taskId && r.task) moveTask(db, taskId, r.task.stage, r.task.stage_since, Date.now());
  },
});

// ---------- routes ----------

function openQuestion(db: DatabaseSync, id: string): QuestionRow {
  const q = db.prepare(`${SELECT} WHERE q.id=?`).get(id) as QuestionRow | undefined;
  if (!q) throw new HttpError(404, NOT_THERE);
  if (q.state !== 'open') throw new HttpError(409, q.state === 'answered' ? ALREADY_ANSWERED : ALREADY_DISMISSED);
  return q;
}

/** Closes a question and, for `retry` or `drop` on a held task, moves the task. Returns the id of the undo line. */
function close(ctx: EngineContext, by: { actor: string; via: string }, id: string, pick: (q: QuestionRow) => { action: string; answer: string | null }): string {
  return inTransaction(ctx, (ob) => {
    const { db } = ctx;
    const now = ctx.now();
    const q = openQuestion(db, id);
    const { action, answer } = pick(q);
    if (action === 'dismiss' && holdsTask(q)) throw new HttpError(409, HOLDS_TASK);
    // A task that has since moved on is left where it is.
    const stage = q.task_stage === 'held' ? action === 'retry' ? 'ready' : action === 'drop' ? 'dropped' : null : null;
    const rowId = stage ? `${q.id}/${q.task_id}` : q.id;
    const before = readRow(db, rowId);
    db.prepare('UPDATE questions SET state=?, answer=?, answered_at=? WHERE id=?').run(action === 'dismiss' ? 'dismissed' : 'answered', answer, now, q.id);
    if (stage) moveTask(db, q.task_id!, stage, now, now);
    const changeId = record(db, { ...by, table: 'questions', rowId, before, after: readRow(db, rowId) });
    ob.add('questions', q.project_key ?? undefined);
    if (stage) ob.add('tasks', q.project_key ?? undefined);
    return changeId;
  });
}

export function questionRoutes(app: Hono<Env>, ctx: EngineContext) {
  // Oldest first: what has waited longest is answered first.
  app.get('/api/questions', (c) => c.json({
    questions: (ctx.db.prepare(`${SELECT} WHERE q.state='open' ORDER BY q.created_at, q.rowid`).all() as unknown as QuestionRow[]).map(view),
  }));

  // Both answer with `{ ok, changeId }` and name the line in the undo log in X-Change-Id.
  app.post('/api/questions/:id/answer', async (c) => {
    const { choice } = await jsonObject(c) as { choice?: unknown };
    const changeId = close(ctx, { actor: c.get('actor'), via: c.get('via') }, c.req.param('id'), (q) => {
      if (typeof choice !== 'string' || !choice) throw new HttpError(400, NO_CHOICE);
      const picked = choicesOf(q).find((o) => o.label === choice);
      if (!picked) throw new HttpError(400, WRONG_CHOICE);
      return { action: picked.action, answer: picked.label };
    });
    c.header('X-Change-Id', changeId);
    return c.json({ ok: true, changeId });
  });

  app.post('/api/questions/:id/dismiss', (c) => {
    const changeId = close(ctx, { actor: c.get('actor'), via: c.get('via') }, c.req.param('id'), () => ({ action: 'dismiss', answer: null }));
    c.header('X-Change-Id', changeId);
    return c.json({ ok: true, changeId });
  });
}
