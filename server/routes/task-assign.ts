// POST /api/tasks/:id/assign: the owner changes who has a task (a card's "Assigned to"). 'auto' hands it back to the
// lead, 'owner' keeps it for the owner (the loop leaves it alone), anything else is the id of a person who works on the
// task's project. Every change is one line in the undo log, and the open screens are told.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { words } from '../../shared/words.ts';
import type { Words } from '../../shared/api.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { HttpError, jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { say } from './now.ts';
import { NO_SUCH_TASK } from './tasks.ts';

export interface TaskAssigned { changeId: string | null; note: { code: string } & Words }

export const TASK_ENDED = 'This task is already finished or dropped, so nobody can be given it. Nothing was changed.';
export const NOT_ON_PROJECT = 'That person does not work on this task\'s project. Choose someone from this project. Nothing was changed.';
export const CHOOSE_WHO = 'Choose who has this task: the lead, you, or a person from its project. Nothing was changed.';

const COLUMNS = ['assign_mode', 'assignee_person_id', 'assignee_owner', 'assign_reason_code', 'assign_reason_tech', 'assign_reason_plain'] as const;

const readAssignee = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM tasks WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

registerUndoable('task_assignee', {
  topic: 'tasks',
  read: readAssignee,
  write(db, id, row) {
    try {
      db.prepare(`UPDATE tasks SET ${COLUMNS.map((c) => `${c}=?`).join(', ')}, updated_at=? WHERE id=?`)
        .run(...COLUMNS.map((c) => row![c] as string | number | null), Date.now(), id);
    } catch { throw new HttpError(409, words('restore_person_gone').plain, { code: 'restore_person_gone', tech: words('restore_person_gone').tech }); }
  },
});

const sameRow = (a: Row, b: Row) => COLUMNS.every((c) => a[c] === b[c]);

export function taskAssignRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;

  app.post('/api/tasks/:id/assign', async (c) => {
    const body = await jsonObject(c);
    const to: unknown = body.to;
    if (typeof to !== 'string' || !to.trim()) throw new HttpError(400, CHOOSE_WHO);
    const id = c.req.param('id');

    const done = transaction(db, (): TaskAssigned => {
      const t = db.prepare('SELECT project_id, stage FROM tasks WHERE id=?').get(id) as { project_id: string; stage: string } | undefined;
      if (!t) throw new HttpError(404, NO_SUCH_TASK);
      if (t.stage === 'merged' || t.stage === 'dropped') throw new HttpError(409, TASK_ENDED);
      const before = readAssignee(db, id)!;
      let after: Row; let note: TaskAssigned['note'];
      if (to === 'auto') {
        after = { assign_mode: 'auto', assignee_person_id: null, assignee_owner: 0, assign_reason_code: null, assign_reason_tech: null, assign_reason_plain: null };
        note = { code: 'assign_auto', tech: 'assignment handed back to the lead', plain: 'The lead will decide who does this when it is its turn.' };
      } else if (to === 'owner') {
        const w = say('assign_owner');
        after = { ...before, assignee_owner: 1, assign_reason_code: 'assign_owner', assign_reason_tech: w.tech, assign_reason_plain: w.plain };
        note = { code: 'assign_owner', ...w };
      } else {
        const p = db.prepare('SELECT name, project_id, working FROM people WHERE id=?').get(to) as { name: string; project_id: string; working: number } | undefined;
        if (!p) throw new HttpError(400, CHOOSE_WHO);
        if (p.project_id !== t.project_id || !p.working) throw new HttpError(409, NOT_ON_PROJECT);
        const w = say('assign_manual', { person: p.name });
        after = { assign_mode: 'manual', assignee_person_id: to, assignee_owner: 0, assign_reason_code: 'assign_manual', assign_reason_tech: w.tech, assign_reason_plain: w.plain };
        note = { code: 'assign_manual', ...w };
      }
      if (sameRow(before, after)) return { changeId: null, note };
      db.prepare(`UPDATE tasks SET ${COLUMNS.map((k) => `${k}=?`).join(', ')}, updated_at=? WHERE id=?`)
        .run(...COLUMNS.map((k) => after[k] as string | number | null), Date.now(), id);
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'task_assignee', rowId: id, before, after });
      return { changeId, note };
    });
    if (done.changeId) {
      ctx.publish({ topic: 'tasks' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done);
  });
}
