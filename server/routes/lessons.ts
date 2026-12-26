// Lessons: what every build and review of a project is told (server/engine/payload.ts). The owner lists, adds, changes and
// turns them off; none is deleted. Every change is one line in the undo log, and the open screens are told. A lesson the
// owner adds here has the source 'feedback' and no source_ref: the owner said it, about no task.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { words } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { lessonsSent } from '../engine/payload.ts';
import type { Env } from '../http/guard.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { projectOf } from './project-of.ts';

/** One lesson as the screen shows it. `sent`: the next build or review of the project is told it. */
export interface LessonView { id: string; text: string; active: boolean; everyProject: boolean; sent: boolean }
export interface LessonChanged { id: string; changeId: string | null; note: { code: string } & Words }

/** The most characters of a lesson a job is sent. */
const LESSON_MAX = 300;

// `used` is left out on purpose: a job that is sent the lesson must not stop its Undo.
const COLUMNS = ['project_id', 'text', 'source', 'source_ref', 'active'];
const readLesson = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM lessons WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

registerUndoable('lessons', {
  topic: 'loops',
  read: readLesson,
  write(db, id, row) {
    if (row === null) { db.prepare('DELETE FROM lessons WHERE id=?').run(id); return; }
    const values = COLUMNS.map((c) => row[c] as string | number | null);
    try {
      if (readLesson(db, id)) db.prepare(`UPDATE lessons SET ${COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
      else db.prepare(`INSERT INTO lessons (id, ${COLUMNS.join(', ')}) VALUES (?,${COLUMNS.map(() => '?').join(',')})`).run(id, ...values);
    } catch { throw refusal(409, 'restore_need_gone'); }
  },
});

/** The project's lessons and those of every project, newest first. */
function list(db: DatabaseSync, project: string): LessonView[] {
  const sent = new Set(lessonsSent(db, project).map((l) => l.id));
  const rows = db.prepare("SELECT id, project_id, text, active FROM lessons WHERE (project_id=? OR project_id IS NULL) AND trim(text) <> '' ORDER BY rowid DESC")
    .all(project) as unknown as { id: string; project_id: string | null; text: string; active: number }[];
  return rows.map((r) => ({ id: r.id, text: r.text, active: r.active === 1, everyProject: r.project_id === null, sent: sent.has(r.id) }));
}

function parseText(v: unknown): string {
  const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  if (!s) throw refusal(400, 'lesson_no_text');
  if (s.length > LESSON_MAX) throw refusal(400, 'lesson_too_long');
  return s;
}

export function lessonRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  function change(c: Context<Env>, work: () => LessonChanged, status: 200 | 201 = 200) {
    const done = transaction(db, work);
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done, status);
  }

  app.get('/api/projects/:project/lessons', (c) => c.json({ lessons: list(db, projectOf(db, c.req.param('project'))) }));

  app.post('/api/projects/:project/lessons', async (c) => {
    const body = await jsonObject(c);
    const project = projectOf(db, c.req.param('project'));
    const said = parseText(body.text);
    return change(c, () => {
      const same = db.prepare('SELECT id FROM lessons WHERE active=1 AND (project_id=? OR project_id IS NULL) AND text=?').get(project, said) as { id: string } | undefined;
      if (same) return { id: same.id, changeId: null, note: words('lesson_same', { id: same.id }) };
      const id = randomUUID();
      db.prepare("INSERT INTO lessons (id, project_id, text, source) VALUES (?,?,?,'feedback')").run(id, project, said);
      const changeId = record(db, { ...by(c), table: 'lessons', rowId: id, before: null, after: readLesson(db, id) });
      return { id, changeId, note: words('lesson_added', { id }) };
    }, 201);
  });

  app.patch('/api/lessons/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    return change(c, () => {
      const before = readLesson(db, id);
      if (!before) throw refusal(404, 'refusal_lesson_gone');
      if ('active' in body && typeof body.active !== 'boolean') throw refusal(400, 'lesson_bad_active');
      const said = 'text' in body ? parseText(body.text) : String(before.text);
      const active = 'active' in body ? Number(body.active) : Number(before.active);
      if (said === before.text && active === before.active) return { id, changeId: null, note: words('lesson_unchanged', { id }) };
      db.prepare('UPDATE lessons SET text=?, active=? WHERE id=?').run(said, active, id);
      const changeId = record(db, { ...by(c), table: 'lessons', rowId: id, before, after: readLesson(db, id) });
      const code = active === before.active ? 'lesson_changed' : active ? 'lesson_on' : 'lesson_off';
      return { id, changeId, note: words(code, { id }) };
    });
  });
}
