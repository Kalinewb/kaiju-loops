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
import { standsStill } from '../engine/sample-projects.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import type { Env } from '../http/guard.ts';
import { say } from './now.ts';

export interface TaskAssigned { changeId: string | null; note: { code: string } & Words }

export const TASK_ENDED = words('assign_task_ended').plain;
export const NOT_ON_PROJECT = words('assign_person_elsewhere').plain;
export const CHOOSE_WHO = words('assign_no_choice').plain;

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
    } catch { throw refusal(409, 'restore_person_gone'); }
  },
});

const sameRow = (a: Row, b: Row) => COLUMNS.every((c) => a[c] === b[c]);

export function taskAssignRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;

  app.post('/api/tasks/:id/assign', async (c) => {
    const body = await jsonObject(c);
    const to: unknown = body.to;
    if (typeof to !== 'string' || !to.trim()) throw refusal(400, 'assign_no_choice');
    const id = c.req.param('id');

    const done = transaction(db, (): TaskAssigned => {
      const t = db.prepare('SELECT project_id, stage FROM tasks WHERE id=?').get(id) as { project_id: string; stage: string } | undefined;
      if (!t) throw refusal(404, 'refusal_task_gone');
      if (t.stage === 'merged' || t.stage === 'dropped') throw refusal(409, 'assign_task_ended');
      const before = readAssignee(db, id)!;
      let after: Row; let note: TaskAssigned['note'];
      if (to === 'auto') {
        after = { assign_mode: 'auto', assignee_person_id: null, assignee_owner: 0, assign_reason_code: null, assign_reason_tech: null, assign_reason_plain: null };
        // On a sample project that stands still nobody is ever chosen.
        const code = standsStill(db, t.project_id) ? 'assign_auto_sample' : 'assign_auto';
        note = { code, ...say(code) };
      } else if (to === 'owner') {
        const w = say('assign_owner');
        after = { ...before, assignee_owner: 1, assign_reason_code: 'assign_owner', assign_reason_tech: w.tech, assign_reason_plain: w.plain };
        note = { code: 'assign_owner', ...w };
      } else {
        const p = db.prepare('SELECT name, project_id, working FROM people WHERE id=?').get(to) as { name: string; project_id: string; working: number } | undefined;
        if (!p) throw refusal(400, 'assign_no_choice');
        if (p.project_id !== t.project_id || !p.working) throw refusal(409, 'assign_person_elsewhere');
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
