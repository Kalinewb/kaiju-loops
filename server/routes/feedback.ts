// What the owner sends from the "+ Idea" and "Feedback" panels (docs/ARCHITECTURE.md section 6). An idea for a project
// goes to its product manager at once (engine/idea-shape.ts); one for no project waits in state 'new'. Good feedback
// becomes a lesson at once. Bad feedback becomes an idea: about a task it is shaped into a task of that project at once;
// with no task to name a project it waits in state 'new' on Plan. Each success is one line in the undo log, so one Undo
// takes all of it back.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Hono } from 'hono';
import type { StreamMessage } from '../../shared/api.ts';
import { CHOICE_TASKS_MAX } from '../../shared/feedback.ts';
import type { FeedbackChoices } from '../../shared/feedback.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { ideaTask, removeIdeaTask, restoreIdeaTask, shapeIntoTask } from '../engine/idea-shape.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';
import { loopWaitNote } from './plan.ts';
import { projectOf } from './project-of.ts';
import { words } from '../../shared/words.ts';

export const IDEA_MAX = 4000;
export const NOTE_MAX = 1000;
export const NAME_MAX = 200;

/** The panel's words after Send (docs/design/screens.md, "Tell the team"). */
export const SAVED = {
  good: words('feedback_saved_good').plain,
  bad: words('feedback_saved_bad').plain,
};

export const NO_IDEA = words('feedback_no_idea').plain;
export const IDEA_TOO_LONG = words('feedback_idea_too_long', { max: IDEA_MAX }).plain;
export const NO_PROJECT = words('feedback_project_gone').plain;
export const NO_VERDICT = words('feedback_no_verdict').plain;
export const NO_ABOUT = words('feedback_no_about').plain;
export const NO_TASK = words('feedback_no_task').plain;
export const NO_TASK_PICKED = words('feedback_no_task_picked').plain;
export const NO_PICK = words('feedback_no_pick').plain;
export const NAME_TOO_LONG = words('feedback_name_too_long').plain;
export const NOTE_NOT_TEXT = words('feedback_note_not_text').plain;
export const NOTE_TOO_LONG = words('feedback_note_too_long', { max: NOTE_MAX }).plain;

// ---------- Undo ----------
// The keys are this module's own, not the table names: whoever else changes ideas registers its own way of undoing.
// Both kinds of line only ever add or remove whole rows, so a row that was changed since is left alone.
// An idea's line holds the bare idea row, or { idea, task } when the idea was shaped as it was sent.

const IDEA_UNDO = 'idea_sent';
const FEEDBACK_UNDO = 'feedback_sent';
const BAD_UNDO = 'feedback_bad_sent';

const one = (db: DatabaseSync, sql: string, id: string): Row | null => {
  const row = db.prepare(sql).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

function insert(db: DatabaseSync, table: 'ideas' | 'feedback' | 'lessons', row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(',')})`)
    .run(...columns.map((c) => row[c] as SQLInputValue));
}

const readIdea = (db: DatabaseSync, id: string) => one(db, 'SELECT * FROM ideas WHERE id=?', id);

const isShaped = (row: Row | null | undefined): row is Row & { idea: Row; task: Row } => !!row && 'task' in row;

/** The same shape as was recorded. With nothing recorded (the line of an Undo) the idea only has to be absent. */
function readSent(db: DatabaseSync, id: string, recorded?: Row | null): Row | null {
  const idea = readIdea(db, id);
  return idea && isShaped(recorded) ? { idea, task: ideaTask(db, id) } : idea;
}

registerUndoable(IDEA_UNDO, {
  topic: 'plan',
  also: ['tasks'],
  read: readSent,
  write(db, id, row) {
    if (isShaped(row)) {
      insert(db, 'ideas', row.idea);
      restoreIdeaTask(db, row.task);
    } else if (row) {
      insert(db, 'ideas', row);
    } else {
      const task = ideaTask(db, id);
      if (task) removeIdeaTask(db, String(task.id));
      db.prepare('DELETE FROM ideas WHERE id=?').run(id);
    }
  },
});

/** The feedback and the lesson it made. `used` is left out: the team using a lesson must not block its Undo. */
function readFeedback(db: DatabaseSync, id: string): Row | null {
  const feedback = one(db, 'SELECT * FROM feedback WHERE id=?', id);
  if (!feedback) return null;
  const lesson = feedback.outcome === 'lesson'
    ? one(db, 'SELECT id, project_id, text, source, source_ref, active FROM lessons WHERE id=?', String(feedback.outcome_ref))
    : null;
  return { feedback, lesson };
}

registerUndoable(FEEDBACK_UNDO, {
  topic: 'events',
  read: readFeedback,
  write(db, id, row) {
    if (row) {
      const { feedback, lesson } = row as { feedback: Row; lesson: Row | null };
      insert(db, 'feedback', feedback);
      if (lesson) insert(db, 'lessons', lesson);
      return;
    }
    db.prepare("DELETE FROM lessons WHERE source='feedback' AND source_ref=?").run(id);
    db.prepare('DELETE FROM feedback WHERE id=?').run(id);
  },
});

/** Bad feedback with the idea it made and that idea's task, if it has one. With nothing recorded, the feedback only has to be absent. */
function readBad(db: DatabaseSync, id: string, recorded?: Row | null): Row | null {
  const feedback = one(db, 'SELECT * FROM feedback WHERE id=?', id);
  if (!feedback || !recorded) return feedback;
  const ideaId = String((recorded.idea as Row).id);
  return { feedback, idea: readIdea(db, ideaId), task: ideaTask(db, ideaId) };
}

registerUndoable(BAD_UNDO, {
  topic: 'plan',
  also: ['tasks', 'events'],
  read: readBad,
  write(db, id, row) {
    if (row) {
      const { feedback, idea, task } = row as { feedback: Row; idea: Row; task: Row | null };
      insert(db, 'ideas', idea);
      if (task) restoreIdeaTask(db, task);
      insert(db, 'feedback', feedback);
      return;
    }
    const sent = one(db, 'SELECT outcome, outcome_ref FROM feedback WHERE id=?', id)!;
    const ref = String(sent.outcome_ref);
    let ideaId = ref;
    if (sent.outcome === 'task') {
      ideaId = String(one(db, 'SELECT source_ref FROM tasks WHERE id=?', ref)!.source_ref);
      removeIdeaTask(db, ref);
    }
    db.prepare('DELETE FROM ideas WHERE id=?').run(ideaId);
    db.prepare('DELETE FROM feedback WHERE id=?').run(id);
  },
});

// ---------- what was sent ----------
// Refusals are never answered with 404: the panels read that as "This is not built yet." and hide the words here.

interface Project { id: string; key: string }

/** The project an idea names, by id or key. Nothing means no particular project. */
function projectNamed(db: DatabaseSync, named: unknown): Project | null {
  if (named === undefined || named === null) return null;
  if (typeof named !== 'string') throw refusal(400, 'feedback_project_gone');
  const id = projectOf(db, named, 'feedback_project_gone', 400);
  return db.prepare('SELECT id, key FROM projects WHERE id=?').get(id) as unknown as Project;
}

interface Task { id: string; project_id: string; key: string; title: string }
const TASK = 'SELECT t.id, t.project_id, p.key, t.title FROM tasks t JOIN projects p ON p.id=t.project_id';

/** The task "the last change" means: the most recently merged one. Feedback on it and the panel's choices both read it here. */
const lastMerged = (db: DatabaseSync) =>
  db.prepare(`${TASK} WHERE t.stage='merged' AND t.merged_at IS NOT NULL ORDER BY t.merged_at DESC, t.rowid DESC LIMIT 1`).get() as Task | undefined;

interface Subject {
  about: 'last_change' | 'task' | 'screen';
  task: Task | null;
  /** What was picked on the screen. */
  screen: string | null;
  /** The lesson's words when the owner added none. */
  praise: string;
}

function subjectOf(db: DatabaseSync, sent: unknown): Subject {
  const { kind, id, name } = (sent && typeof sent === 'object' ? sent : {}) as { kind?: unknown; id?: unknown; name?: unknown };
  const praised = (task: Task) => `Keep doing what was done in "${task.title}".`;
  if (kind === 'last') {
    const task = lastMerged(db);
    return { about: 'last_change', task: task ?? null, screen: null, praise: task ? praised(task) : 'Keep doing what the last change did.' };
  }
  if (kind === 'task') {
    if (id === undefined || id === null || id === '') throw refusal(400, 'feedback_no_task_picked');
    const task = typeof id === 'string' ? db.prepare(`${TASK} WHERE t.id=?`).get(id) as Task | undefined : undefined;
    if (!task) throw refusal(400, 'feedback_no_task');
    return { about: 'task', task, screen: null, praise: praised(task) };
  }
  if (kind === 'screen') {
    const screen = typeof name === 'string' ? name.trim() : '';
    if (!screen) throw refusal(400, 'feedback_no_pick');
    if (screen.length > NAME_MAX) throw refusal(400, 'feedback_name_too_long');
    return { about: 'screen', task: null, screen, praise: `Keep this as it is on the screen: ${screen}.` };
  }
  throw refusal(400, 'feedback_no_about');
}

/** The idea's words for bad feedback. They name what was meant by its title, never by an id. */
function badText({ task, screen }: Subject, note: string): string {
  const title = task?.title ?? screen ?? 'the last change';
  return note
    ? `${note}\n\nThe owner sent this as bad feedback about "${title}".`
    : `Make "${title}" better\n\nThe owner marked it as bad and gave no reason.`;
}

function noteOf(sent: unknown): string {
  if (sent === undefined || sent === null) return '';
  if (typeof sent !== 'string') throw refusal(400, 'feedback_note_not_text');
  const note = sent.trim();
  if (note.length > NOTE_MAX) throw refusal(400, 'feedback_note_too_long', { max: NOTE_MAX });
  return note;
}

// ---------- routes ----------

export function feedbackRoutes(app: Hono<Env>, ctx: EngineContext) {
  const { db } = ctx;
  const told = (topic: StreamMessage['topic'], project?: string) => ctx.publish({ topic, ...(project ? { project } : {}) });

  // What the two panels offer. Read-only, so nothing is recorded and nothing is published.
  app.get('/api/feedback/choices', (c) => {
    const projects = db.prepare('SELECT id, name FROM projects ORDER BY name COLLATE NOCASE, rowid').all();
    const tasks = db.prepare(`SELECT id, title FROM tasks WHERE stage IN ('ready','building','tests','review','merging','merged')
      ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(CHOICE_TASKS_MAX);
    const last = lastMerged(db);
    const answer: FeedbackChoices = {
      projects: projects.map((p) => ({ id: String(p.id), name: String(p.name) })),
      tasks: tasks.map((t) => ({ id: String(t.id), title: String(t.title) })),
      last: last ? { id: last.id, title: last.title } : null,
    };
    return c.json(answer);
  });

  app.post('/api/ideas', async (c) => {
    const body = await jsonObject(c);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw refusal(400, 'feedback_no_idea');
    if (text.length > IDEA_MAX) throw refusal(400, 'feedback_idea_too_long', { max: IDEA_MAX });
    const id = randomUUID();
    const { changeId, project, taskId } = transaction(db, () => {
      const project = projectNamed(db, body.project);
      const now = ctx.now();
      insert(db, 'ideas', { id, project_id: project?.id ?? null, text, state: 'new', created_at: now });
      const taskId = project ? shapeIntoTask(db, { id, text, task_ids: '[]' }, project.id, now) : undefined;
      const after = taskId ? { idea: readIdea(db, id), task: ideaTask(db, id) } : readIdea(db, id);
      return { project, taskId, changeId: record(db, { actor: c.get('actor'), via: c.get('via'), table: IDEA_UNDO, rowId: id, before: null, after }) };
    });
    told('plan', project?.key);
    if (project) told('tasks', project.key);
    c.header('X-Change-Id', changeId);
    const waits = project ? loopWaitNote(db, 'idea_saved_waiting', project.id, { id, taskId }, ctx.now()) : null;
    return c.json({ id, note: waits ?? words(project ? 'idea_saved_shaping' : 'idea_saved_no_project', { id, taskId }) }, 201);
  });

  app.post('/api/feedback', async (c) => {
    const body = await jsonObject(c);
    const verdict: unknown = body.verdict;
    if (verdict !== 'good' && verdict !== 'bad') throw refusal(400, 'feedback_no_verdict');
    const note = noteOf(body.note);
    const id = randomUUID();
    const { changeId, project, shaped, taskId } = transaction(db, () => {
      const subject = subjectOf(db, body.about);
      const { about, task, screen, praise } = subject;
      const now = ctx.now();
      const lessonId = verdict === 'good' ? randomUUID() : null;
      // Bad feedback becomes an idea. With a task it is shaped at once; without one no project is known.
      const ideaId = verdict === 'bad' ? randomUUID() : null;
      let taskId: string | undefined;
      if (ideaId) {
        const text = badText(subject, note);
        insert(db, 'ideas', { id: ideaId, project_id: task?.project_id ?? null, text, state: 'new', created_at: now });
        if (task) taskId = shapeIntoTask(db, { id: ideaId, text, task_ids: '[]' }, task.project_id, now);
      }
      insert(db, 'feedback', {
        id, polarity: verdict, about, task_id: task?.id ?? null, screen_ref: screen === null ? null : JSON.stringify({ label: screen }),
        // A new idea is not one of the outcomes the column allows, so it has none; the ref still names the idea.
        text: note, outcome: lessonId ? 'lesson' : taskId ? 'task' : null, outcome_ref: lessonId ?? taskId ?? ideaId, created_at: now,
      });
      if (lessonId) insert(db, 'lessons', { id: lessonId, project_id: task?.project_id ?? null, text: note || praise, source: 'feedback', source_ref: id });
      const table = ideaId ? BAD_UNDO : FEEDBACK_UNDO;
      const after = ideaId ? readBad(db, id, { idea: { id: ideaId } }) : readFeedback(db, id);
      const shaped = task && ideaId && taskId ? { project: task.project_id, id: ideaId, taskId } : null;
      return { project: task?.key, shaped, taskId, changeId: record(db, { actor: c.get('actor'), via: c.get('via'), table, rowId: id, before: null, after }) };
    });
    told('events', project);
    if (verdict === 'bad') told('plan', project);
    if (taskId) told('tasks', project);
    c.header('X-Change-Id', changeId);
    // No field called `outcome`: the panel would show its value in place of the sentence.
    // When the product manager would not get to it as promised, bad feedback says why, as an idea does.
    const waits = shaped ? loopWaitNote(db, 'idea_saved_waiting', shaped.project, { id: shaped.id, taskId: shaped.taskId }, ctx.now()) : null;
    if (waits) return c.json({ id, text: waits.plain, note: waits }, 201);
    const text = verdict === 'bad' && !taskId ? words('feedback_saved_bad_no_project').plain : SAVED[verdict];
    return c.json({ id, text }, 201);
  });
}
