// POST /api/tasks/:id/hint: the owner leaves a note for the task's next attempt (a card's "Give a hint"). It replaces the
// task's hint; an attempt already running does not see it. One line in the undo log that holds only the hint, so Undo never
// overwrites a newer change to another column. The open screens are told.
// The same text sent again changes nothing, except on a task in triage that the product manager has stopped asking about
// (gaveUp) and that the owner does not keep, on a project that does not stand still: only the task's updated_at moves, so
// the failures before no longer count and triage is asked again. There is no line in the undo log then.
import type { Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { HINT_MAX } from '../../shared/task-detail.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { standsStill } from '../engine/sample-projects.ts';
import { gaveUp } from '../engine/triage.ts';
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

export function taskHintRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish' | 'now'>): void {
  const { db } = ctx;

  app.post('/api/tasks/:id/hint', async (c) => {
    const body = await jsonObject(c);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw refusal(400, 'hint_no_text');
    if (text.length > HINT_MAX) throw refusal(400, 'hint_too_long');
    const id = c.req.param('id');

    let again = false;

    const done = transaction(db, (): TaskHinted => {
      const t = db.prepare('SELECT project_id, stage, hint, assignee_owner FROM tasks WHERE id=?').get(id) as { project_id: string; stage: string; hint: string | null; assignee_owner: number } | undefined;
      if (!t) throw refusal(404, 'refusal_task_gone');
      if (t.stage === 'merged' || t.stage === 'dropped') throw refusal(409, 'hint_task_ended');
      // On a sample project that stands still no attempt ever comes, so the note promises none.
      const still = standsStill(db, t.project_id);
      const note = (code: 'hint_saved' | 'hint_saved_sample' | 'hint_same' | 'hint_same_sample' | 'hint_again') => ({ code, ...say(code) });
      if (t.hint === text) {
        again = !still && t.stage === 'triage' && t.assignee_owner === 0 && gaveUp(db, id);
        if (!again) return { changeId: null, note: note(still ? 'hint_same_sample' : 'hint_same') };
        db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(ctx.now(), id);
        return { changeId: null, note: note('hint_again') };
      }
      db.prepare('UPDATE tasks SET hint=?, updated_at=? WHERE id=?').run(text, ctx.now(), id);
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'task_hint', rowId: id, before: { hint: t.hint }, after: { hint: text } });
      return { changeId, note: note(still ? 'hint_saved_sample' : 'hint_saved') };
    });
    if (done.changeId || again) ctx.publish({ topic: 'tasks' });
    if (done.changeId) c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
