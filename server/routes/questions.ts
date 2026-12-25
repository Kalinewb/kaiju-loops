// The questions the owner is asked ("Needs you"): list the open ones, answer one with a choice, or dismiss it
// (docs/ARCHITECTURE.md section 6). Answers the server can act on are `retry` (a held task goes back in the queue),
// `drop` (the task is dropped), `approve` (a task held for the owner's OK starts its merge) and `dismiss`; any other choice
// is recorded on the question for whoever asked.
// A question the engineers wait on for words (`takesAnswer`) also takes a `text` with `retry`: it is stored as the task's
// hint, which the next build is sent. For an engineer's own question the hint also says what was asked. These are an
// engineer's question, a task out of attempts, a task that could not be split, and a finished change that waits for the
// owner's OK, where the words go with "Send it back" and say what should be different.
// On a sample project that stands still nothing follows an answer, so the reply to one also says that, as `note`.
// Each change is one line in the undo log, and Undo puts back the question and, when it moved, its task. A task held for an
// OK still has its attempt open: `retry` and `drop` end it (stopped, not counted) and Undo opens it again, so the line's row
// id carries the attempt's id. The task's hint is part of the row only when the answer stored a text. `approve` leaves no
// Undo line: the merge starts, and the owner can still press Stop on the card.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import type { OpenQuestion, QuestionChoice, QuestionKind } from '../../shared/questions.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { applyEvent, inTransaction, setPhase } from '../engine/apply.ts';
import { hasWorkLoop } from '../engine/project-loops.ts';
import { standsStill } from '../engine/sample-projects.ts';
import type { EngineContext } from '../engine/context.ts';
import { words } from '../../shared/words.ts';
import { HINT_MAX } from '../../shared/task-detail.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import type { Env } from '../http/guard.ts';

export type { OpenQuestion, QuestionChoice, QuestionKind };

export const NOT_THERE = words('question_not_there').plain;
export const ALREADY_ANSWERED = words('question_already_answered').plain;
export const ALREADY_DISMISSED = words('question_already_dismissed').plain;
export const NO_CHOICE = words('question_no_choice').plain;
export const WRONG_CHOICE = words('question_wrong_choice').plain;
export const HOLDS_TASK = words('question_holds_task').plain;

interface QuestionRow {
  id: string; kind: QuestionKind; task_id: string | null; blocks_text: string | null; choices: string; state: 'open' | 'answered' | 'dismissed';
  project_id: string | null; body_code: string | null; body_tech: string | null; body_plain: string | null;
  project_key: string | null; project_name: string | null; task_title: string | null; task_stage: string | null;
}

const SELECT = `SELECT q.*, p.key AS project_key, p.name AS project_name, t.title AS task_title, t.stage AS task_stage
  FROM questions q LEFT JOIN projects p ON p.id = q.project_id LEFT JOIN tasks t ON t.id = q.task_id`;

const choicesOf = (q: QuestionRow) => JSON.parse(q.choices) as QuestionChoice[];
/** The task is on hold, and one of this question's answers is what releases it. */
const holdsTask = (q: QuestionRow) => q.task_stage === 'held' && choicesOf(q).some((c) => c.action === 'retry' || c.action === 'drop' || c.action === 'approve');

/** The questions an engineer asked, the second code for those stored before the first one existed. */
const ENGINEER_ASKED = ['question_engineer_asks', 'needs_you'];
/** The question that holds a finished change for the owner's OK; its `retry` choice is "Send it back". */
const NEEDS_OK = 'question_needs_ok';
/** The questions whose answer is words for the next engineer: what was asked, what to try next, or what should be different. */
const ANSWERED_IN_WORDS = [...ENGINEER_ASKED, 'question_attempts_cap', 'question_cannot_split', NEEDS_OK];
const takesAnswer = (q: QuestionRow) => holdsTask(q) && choicesOf(q).some((c) => c.action === 'retry') && ANSWERED_IN_WORDS.includes(q.body_code ?? '');

/**
 * The task's hint for a text the owner answered with. A build that goes on from kept work is not told what was asked, and
 * the one after a change sent back starts clean, so there the hint says it.
 */
function hintFor(q: QuestionRow, text: string): string {
  if (q.body_code === NEEDS_OK) return `The owner looked at the finished change and sent it back. What should be different: ${text}`;
  return ENGINEER_ASKED.includes(q.body_code ?? '') ? `The question was: ${q.body_tech ?? q.body_code}\nThe owner answered: ${text}` : text;
}

/**
 * How many different tasks are on hold until the owner answers an open question (holdsTask), in projects where a loop that
 * takes tasks runs; with a project id, only that project's. Reads only.
 */
export function tasksHeldByQuestion(db: DatabaseSync, project: string | null): number {
  const rows = db.prepare(`${SELECT} WHERE q.state='open' AND (? IS NULL OR t.project_id=?) AND ${hasWorkLoop('t.project_id')}`)
    .all(project, project) as unknown as QuestionRow[];
  return new Set(rows.filter(holdsTask).map((q) => q.task_id)).size;
}

function view(q: QuestionRow): OpenQuestion {
  return {
    id: q.id, kind: q.kind, project: q.project_name, projectId: q.project_id, taskId: q.task_id, taskTitle: q.task_title, blocks: q.blocks_text,
    body: { tech: q.body_tech ?? q.body_code ?? 'question without a recorded text', plain: q.body_plain ?? 'Something is waiting for your answer.' },
    choices: choicesOf(q), canDismiss: !holdsTask(q), ...(takesAnswer(q) ? { takesAnswer: true as const } : {}),
  };
}

// ---------- Undo ----------
// The row id is the question's id, followed by "/<task id>" when the change also moved that task. Only then is the
// task part of the row, so later work on a task that was left alone never stands in the way of an Undo. It ends with
// "/<attempt id>" when the change also ended the task's open attempt: that attempt's end is then part of the row.

const ATTEMPT_END = 'ended_at, outcome, counted, fail_code, fail_tech, fail_plain, fail_plain_by';

function readRow(db: DatabaseSync, rowId: string, withHint: boolean): Row | null {
  const [id, taskId, attemptId] = rowId.split('/');
  const q = db.prepare('SELECT state, answer, answered_at FROM questions WHERE id=?').get(id);
  if (!q) return null;
  if (!taskId) return { ...q };
  const row: Row = { ...q, task: { ...db.prepare(`SELECT stage, stage_since${withHint ? ', hint' : ''} FROM tasks WHERE id=?`).get(taskId) } };
  if (attemptId) row.attempt = { ...db.prepare(`SELECT ${ATTEMPT_END} FROM attempts WHERE id=?`).get(attemptId) };
  return row;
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
  // The hint is read only for a line that recorded one, so a later hint never stands in the way of the others.
  read: (db, rowId, recorded) => readRow(db, rowId, 'hint' in ((recorded?.task ?? {}) as Row)),
  write(db, rowId, row) {
    const [id, taskId, attemptId] = rowId.split('/');
    // A question is never made or removed here, so there is always a row to put back.
    const r = row as { state: string; answer: string | null; answered_at: number | null; task?: { stage: string; stage_since: number; hint?: string | null }; attempt?: Record<string, number | string | null> };
    db.prepare('UPDATE questions SET state=?, answer=?, answered_at=? WHERE id=?').run(r.state, r.answer, r.answered_at, id);
    if (taskId && r.task) {
      moveTask(db, taskId, r.task.stage, r.task.stage_since, Date.now());
      if (r.task.hint !== undefined) db.prepare('UPDATE tasks SET hint=? WHERE id=?').run(r.task.hint, taskId);
    }
    if (attemptId && r.attempt) {
      const a = r.attempt;
      db.prepare(`UPDATE attempts SET ended_at=?, outcome=?, counted=?, fail_code=?, fail_tech=?, fail_plain=?, fail_plain_by=? WHERE id=?`)
        .run(a.ended_at, a.outcome, a.counted, a.fail_code, a.fail_tech, a.fail_plain, a.fail_plain_by, attemptId);
    }
  },
});

// ---------- routes ----------

function openQuestion(db: DatabaseSync, id: string): QuestionRow {
  const q = db.prepare(`${SELECT} WHERE q.id=?`).get(id) as QuestionRow | undefined;
  if (!q) throw refusal(404, 'question_not_there');
  if (q.state !== 'open') throw refusal(409, q.state === 'answered' ? 'question_already_answered' : 'question_already_dismissed');
  return q;
}

/**
 * Closes a question and, for `retry` or `drop` on a held task, moves the task (and ends its open attempt: stopped, not counted);
 * for `approve` on a task held for an OK, starts its merge. A `hint` that `pick` gives (only with `retry` on a held task)
 * replaces the task's hint. Returns the id of the undo line, or null when there is none.
 */
function close(ctx: EngineContext, by: { actor: string; via: string }, id: string, pick: (q: QuestionRow) => { action: string; answer: string | null; hint?: string }): string | null {
  return inTransaction(ctx, (ob) => {
    const { db } = ctx;
    const now = ctx.now();
    const q = openQuestion(db, id);
    const { action, answer, hint } = pick(q);
    if (action === 'dismiss' && holdsTask(q)) throw refusal(409, 'question_holds_task');
    // A task that has since moved on is left where it is.
    const stage = q.task_stage === 'held' ? action === 'retry' ? 'ready' : action === 'drop' ? 'dropped' : null : null;
    // A task held for an OK still has the attempt that passed open; sent back or dropped, it ends there.
    const open = stage ? db.prepare('SELECT id, n FROM attempts WHERE task_id=? AND ended_at IS NULL ORDER BY n DESC LIMIT 1').get(q.task_id) as { id: string; n: number } | undefined : undefined;
    const rowId = stage ? `${q.id}/${q.task_id}${open ? `/${open.id}` : ''}` : q.id;
    const before = readRow(db, rowId, hint !== undefined);
    db.prepare('UPDATE questions SET state=?, answer=?, answered_at=? WHERE id=?').run(action === 'dismiss' ? 'dismissed' : 'answered', answer, now, q.id);
    if (stage) moveTask(db, q.task_id!, stage, now, now);
    if (hint !== undefined) db.prepare('UPDATE tasks SET hint=? WHERE id=?').run(hint, q.task_id);
    if (open) {
      const w = words('stopped', { n: open.n, by: 'the owner' });
      db.prepare("UPDATE attempts SET ended_at=?, outcome='stopped', counted=0, fail_code=?, fail_tech=?, fail_plain=?, fail_plain_by='template' WHERE id=?").run(now, w.code, w.tech, w.plain, open.id);
    }
    // "Merge it": the merge starts in the same transaction. No Undo line, the owner can still press Stop on the card.
    if (action === 'approve' && q.task_stage === 'held' && applyEvent(ctx, ob, q.task_id!, { type: 'owner_approve' })) {
      ob.add('questions', q.project_key ?? undefined);
      return null;
    }
    const changeId = record(db, { ...by, table: 'questions', rowId, before, after: readRow(db, rowId, hint !== undefined) });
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

  // Both answer with `{ ok, changeId }` and name the line in the undo log in X-Change-Id (null, and no header, when the answer has none).
  app.post('/api/questions/:id/answer', async (c) => {
    const { choice, text } = await jsonObject(c) as { choice?: unknown; text?: unknown };
    // Set when the answer is one that a project's team would act on, and there is none.
    let note: { tech: string; plain: string } | undefined;
    const changeId = close(ctx, { actor: c.get('actor'), via: c.get('via') }, c.req.param('id'), (q) => {
      if (typeof choice !== 'string' || !choice) throw refusal(400, 'question_no_choice');
      const picked = choicesOf(q).find((o) => o.label === choice);
      if (!picked) throw refusal(400, 'question_wrong_choice');
      if (picked.action !== 'dismiss' && q.project_id && standsStill(ctx.db, q.project_id)) {
        const { tech, plain } = words('sample_answer_ends');
        note = { tech, plain };
      }
      const said = picked.action === 'retry' && takesAnswer(q) && typeof text === 'string' ? text.trim() : '';
      if (said.length > HINT_MAX) throw refusal(400, 'hint_too_long');
      return { action: picked.action, answer: picked.label, ...(said ? { hint: hintFor(q, said) } : {}) };
    });
    if (changeId) c.header('X-Change-Id', changeId);
    return c.json({ ok: true, changeId, ...(note ? { note } : {}) });
  });

  app.post('/api/questions/:id/dismiss', (c) => {
    const changeId = close(ctx, { actor: c.get('actor'), via: c.get('via') }, c.req.param('id'), () => ({ action: 'dismiss', answer: null }));
    if (changeId) c.header('X-Change-Id', changeId);
    return c.json({ ok: true, changeId });
  });
}
