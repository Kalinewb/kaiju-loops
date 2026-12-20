// What the owner sends from the "+ Idea" and "Feedback" panels (docs/ARCHITECTURE.md section 6). An idea waits in
// state 'new' to be shaped. Good feedback becomes a lesson at once; bad feedback is stored with no outcome, which
// marks it for the product manager. Each success is one line in the undo log, so one Undo takes all of it back.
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
import { HttpError, jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';

export const IDEA_MAX = 4000;
export const NOTE_MAX = 1000;
export const NAME_MAX = 200;

/** The panel's words after Send (docs/design/screens.md, "Tell the team"). */
export const SAVED = {
  good: 'Saved as a lesson: the team keeps doing this.',
  bad: 'Saved. The product manager turns it into a task or a rule, and tells you which.',
} as const;

export const NO_IDEA = 'Write what should be built or fixed, then press "Add" again. Nothing was saved.';
export const IDEA_TOO_LONG = `This idea is too long. Keep it under ${IDEA_MAX} characters, or send it as several ideas. Nothing was saved.`;
export const NO_PROJECT = 'This project is not in VibMngr any more. Choose another one. Nothing was saved.';
export const NO_VERDICT = 'Choose Good or Bad, then press "Send" again. Nothing was saved.';
export const NO_ABOUT = 'Choose what your feedback is about, then press "Send" again. Nothing was saved.';
export const NO_TASK = 'That task is not there any more. Choose another one. Nothing was saved.';
export const NO_TASK_PICKED = 'No task was picked. Pick one, or choose something else under "About", then press "Send" again. Nothing was saved.';
export const NO_PICK = 'Pick what you mean on the screen, then press "Send" again. Nothing was saved.';
export const NAME_TOO_LONG = 'What you picked has too long a name to save. Pick something smaller on the screen. Nothing was saved.';
export const NOTE_NOT_TEXT = 'What you wrote under "Say more" could not be read. Type it again. Nothing was saved.';
export const NOTE_TOO_LONG = `What you wrote under "Say more" is too long. Keep it under ${NOTE_MAX} characters. Nothing was saved.`;

// ---------- Undo ----------
// The keys are this module's own, not the table names: whoever else changes ideas registers its own way of undoing.
// Both kinds of line only ever add or remove whole rows, so a row that was changed since is left alone.

const IDEA_UNDO = 'idea_sent';
const FEEDBACK_UNDO = 'feedback_sent';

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

registerUndoable(IDEA_UNDO, {
  topic: 'plan',
  read: readIdea,
  write(db, id, row) {
    if (row) insert(db, 'ideas', row);
    else db.prepare('DELETE FROM ideas WHERE id=?').run(id);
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

// ---------- what was sent ----------
// Refusals are never answered with 404: the panels read that as "This is not built yet." and hide the words here.

interface Project { id: string; key: string }

/** The project an idea names, by id or key. Nothing means no particular project. */
function projectNamed(db: DatabaseSync, named: unknown): Project | null {
  if (named === undefined || named === null) return null;
  const row = typeof named === 'string'
    ? db.prepare('SELECT id, key FROM projects WHERE id=? OR key=? ORDER BY id=? DESC').get(named, named, named) as Project | undefined
    : undefined;
  if (!row) throw new HttpError(400, NO_PROJECT);
  return row;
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
    if (id === undefined || id === null || id === '') throw new HttpError(400, NO_TASK_PICKED);
    const task = typeof id === 'string' ? db.prepare(`${TASK} WHERE t.id=?`).get(id) as Task | undefined : undefined;
    if (!task) throw new HttpError(400, NO_TASK);
    return { about: 'task', task, screen: null, praise: praised(task) };
  }
  if (kind === 'screen') {
    const screen = typeof name === 'string' ? name.trim() : '';
    if (!screen) throw new HttpError(400, NO_PICK);
    if (screen.length > NAME_MAX) throw new HttpError(400, NAME_TOO_LONG);
    return { about: 'screen', task: null, screen, praise: `Keep this as it is on the screen: ${screen}.` };
  }
  throw new HttpError(400, NO_ABOUT);
}

function noteOf(sent: unknown): string {
  if (sent === undefined || sent === null) return '';
  if (typeof sent !== 'string') throw new HttpError(400, NOTE_NOT_TEXT);
  const note = sent.trim();
  if (note.length > NOTE_MAX) throw new HttpError(400, NOTE_TOO_LONG);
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
    if (!text) throw new HttpError(400, NO_IDEA);
    if (text.length > IDEA_MAX) throw new HttpError(400, IDEA_TOO_LONG);
    const id = randomUUID();
    const { changeId, project } = transaction(db, () => {
      const project = projectNamed(db, body.project);
      insert(db, 'ideas', { id, project_id: project?.id ?? null, text, state: 'new', created_at: ctx.now() });
      return { project, changeId: record(db, { actor: c.get('actor'), via: c.get('via'), table: IDEA_UNDO, rowId: id, before: null, after: readIdea(db, id) }) };
    });
    told('plan', project?.key);
    c.header('X-Change-Id', changeId);
    return c.json({ id }, 201);
  });

  app.post('/api/feedback', async (c) => {
    const body = await jsonObject(c);
    const verdict: unknown = body.verdict;
    if (verdict !== 'good' && verdict !== 'bad') throw new HttpError(400, NO_VERDICT);
    const note = noteOf(body.note);
    const id = randomUUID();
    const { changeId, project } = transaction(db, () => {
      const { about, task, screen, praise } = subjectOf(db, body.about);
      const lesson = verdict === 'good' ? randomUUID() : null;
      insert(db, 'feedback', {
        id, polarity: verdict, about, task_id: task?.id ?? null, screen_ref: screen === null ? null : JSON.stringify({ label: screen }),
        text: note, outcome: lesson ? 'lesson' : null, outcome_ref: lesson, created_at: ctx.now(),
      });
      if (lesson) insert(db, 'lessons', { id: lesson, project_id: task?.project_id ?? null, text: note || praise, source: 'feedback', source_ref: id });
      return { project: task?.key, changeId: record(db, { actor: c.get('actor'), via: c.get('via'), table: FEEDBACK_UNDO, rowId: id, before: null, after: readFeedback(db, id) }) };
    });
    told('events', project);
    c.header('X-Change-Id', changeId);
    // No field called `outcome`: the panel would show its value in place of the sentence.
    return c.json({ id, text: SAVED[verdict] }, 201);
  });
}
