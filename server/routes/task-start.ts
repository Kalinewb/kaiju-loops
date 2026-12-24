// POST /api/tasks/:id/start: the owner starts a stopped task again (a card's "Start"). Only a task the owner's Stop holds
// (stage held, its open wait has the cause held_stopped) goes back: to ready, waiting for its turn, with no job and no attempt
// changed; the next claim makes a fresh attempt. A task held for a question is released by answering it, never here.
// One Undo line holds the task again (the tasks table's whole-row Undo, server/engine/task-undo.ts), as the Stop's does.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { words } from '../../shared/words.ts';
import type { Words } from '../../shared/api.ts';
import { record } from '../changes.ts';
import type { Row } from '../changes.ts';
import '../engine/task-undo.ts'; // registers the Undo of the tasks table
import { applyEvent, getTask, inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { standsStill } from '../engine/sample-projects.ts';
import { refusal } from '../http/refusal.ts';
import type { Env } from '../http/guard.ts';

/** True when the owner's Stop holds the task: stage held and exactly one open wait, with the cause held_stopped. The one rule for Start. */
export function stoppedByOwner(db: DatabaseSync, id: string): boolean {
  const t = getTask(db, id);
  if (!t || t.stage !== 'held') return false;
  const wait = db.prepare('SELECT cause_code FROM phases WHERE task_id=? AND ended_at IS NULL').all(id) as { cause_code: string | null }[];
  return wait.length === 1 && wait[0].cause_code === 'held_stopped';
}

export interface TaskStarted { changeId: string; note: { code: string } & Words }

export function taskStartRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.post('/api/tasks/:id/start', (c) => {
    const id = c.req.param('id');
    const done = inTransaction(ctx, (ob): TaskStarted => {
      const before = getTask(db, id);
      if (!before) throw refusal(404, 'refusal_task_gone');
      if (!stoppedByOwner(db, id)) throw refusal(409, 'start_task_not_stopped');

      const t = applyEvent(ctx, ob, id, { type: 'owner_start' });
      if (!t) throw refusal(409, 'start_task_not_stopped'); // cannot happen after the checks above; the transaction is undone

      // Undo holds the task again: the recorded "before" is the held row, the result the ready row.
      const after = getTask(db, id) as Row;
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'tasks', rowId: id, before: before as Row, after });
      // Like the history line (server/engine/apply.ts), the reply promises no turn on a sample project that stands still.
      const w = words(standsStill(db, before.project_id) ? 'task_started_sample' : 'task_started');
      return { changeId, note: { code: w.code, tech: w.tech, plain: w.plain } };
    });
    c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
