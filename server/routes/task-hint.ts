// POST /api/tasks/:id/hint: the owner leaves a note for the task's next attempt (a card's "Give a hint"). It replaces the
// task's hint; an attempt already running does not see it. One line in the undo log that holds only the hint, so Undo never
// overwrites a newer change to another column. The open screens are told.
import type { Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { HINT_MAX } from '../../shared/task-detail.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { standsStill } from '../engine/sample-projects.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import type { Env } from '../http/guard.ts';
import { say } from './now.ts';

export interface TaskHinted { changeId: string | null; note: { code: string } & Words }

export { HINT_MAX };

registerUndoable('task_hint', {
  topic: 'tasks',
  read(db, id) {
    const row = db.prepare('SELECT hint FROM tasks WHERE id=?').get(id) as Row | undefined;
    return row ? { ...row } : null;
  },
  write(db, id, row) {
    db.prepare('UPDATE tasks SET hint=?, updated_at=? WHERE id=?').run(row!.hint as string | null, Date.now(), id);
  },
});

export function taskHintRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;

  app.post('/api/tasks/:id/hint', async (c) => {
    const body = await jsonObject(c);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw refusal(400, 'hint_no_text');
    if (text.length > HINT_MAX) throw refusal(400, 'hint_too_long');
    const id = c.req.param('id');

    const done = transaction(db, (): TaskHinted => {
      const t = db.prepare('SELECT project_id, stage, hint FROM tasks WHERE id=?').get(id) as { project_id: string; stage: string; hint: string | null } | undefined;
      if (!t) throw refusal(404, 'refusal_task_gone');
      if (t.stage === 'merged' || t.stage === 'dropped') throw refusal(409, 'hint_task_ended');
      // On a sample project that stands still no attempt ever comes, so the note promises none.
      const still = standsStill(db, t.project_id);
      const note = (code: 'hint_saved' | 'hint_saved_sample' | 'hint_same' | 'hint_same_sample') => ({ code, ...say(code) });
      if (t.hint === text) return { changeId: null, note: note(still ? 'hint_same_sample' : 'hint_same') };
      db.prepare('UPDATE tasks SET hint=?, updated_at=? WHERE id=?').run(text, Date.now(), id);
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'task_hint', rowId: id, before: { hint: t.hint }, after: { hint: text } });
      return { changeId, note: note(still ? 'hint_saved_sample' : 'hint_saved') };
    });
    if (done.changeId) {
      ctx.publish({ topic: 'tasks' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done);
  });
}
