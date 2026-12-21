// POST /api/tasks/:id/stop: the owner stops a task (a card's "Stop"). In one transaction every job of the task that is
// queued or leased is ended, so that no machine holds it any more (a leased one is marked lost, the way a lost lease is,
// so the machine's next heartbeat is told to stop it), the open attempt ends as stopped and is not counted, and the task
// is held with a wait whose cause says the owner stopped it. No question is written: the owner decided, so nobody is asked.
// One Undo line puts the task back to ready, waiting for its turn (the tasks table's whole-row Undo, server/engine/task-undo.ts).
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { STOPPABLE } from '../../shared/flow.ts';
import { words } from '../../shared/words.ts';
import type { Words } from '../../shared/api.ts';
import { record } from '../changes.ts';
import type { Row } from '../changes.ts';
import '../engine/task-undo.ts'; // registers the Undo of the tasks table
import { applyEvent, getTask, inTransaction } from '../engine/apply.ts';
import type { EngineContext } from '../engine/context.ts';
import { refusal } from '../http/refusal.ts';
import type { Env } from '../http/guard.ts';

export interface TaskStopped { changeId: string; note: { code: string } & Words }

/** Ends every job of the task that no one has finished: a leased one the way a lost lease is, a queued one the same way. */
function endJobs(db: DatabaseSync, taskId: string, now: number): number {
  return Number(db.prepare("UPDATE jobs SET state='lost', ended_at=?, lease_until=NULL WHERE task_id=? AND state IN ('queued','leased')").run(now, taskId).changes);
}

export function taskStopRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.post('/api/tasks/:id/stop', (c) => {
    const id = c.req.param('id');
    const done = inTransaction(ctx, (ob): TaskStopped => {
      const before = getTask(db, id);
      if (!before) throw refusal(404, 'refusal_task_gone');
      if (before.stage === 'merged' || before.stage === 'dropped') throw refusal(409, 'stop_task_ended');
      if (before.stage === 'held') throw refusal(409, 'stop_task_held');
      if (!STOPPABLE.includes(before.stage)) throw refusal(409, 'stop_task_shaping');
      // A leased merge job may already have pushed to the main line: stopping now would drop its finish and lose the merge.
      if (before.stage === 'merging' && db.prepare("SELECT 1 FROM jobs WHERE task_id=? AND kind='merge' AND state='leased'").get(id)) throw refusal(409, 'stop_task_merging');
      const now = ctx.now();

      endJobs(db, id, now);
      const t = applyEvent(ctx, ob, id, { type: 'owner_stop' });
      if (!t) throw refusal(409, 'stop_task_shaping'); // cannot happen after the checks above; the transaction is undone
      ob.add('machines');

      // Undo puts the task back to ready, waiting for its turn, whatever it was doing: the recorded "before" says so.
      const after = getTask(db, id) as Row;
      const back: Row = { ...before, stage: 'ready', ...(before.stage === 'ready' ? {} : { stage_since: now }) };
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'tasks', rowId: id, before: back, after });
      const w = words('held_stopped');
      return { changeId, note: { code: w.code, tech: w.tech, plain: w.plain } };
    });
    c.header('X-Change-Id', done.changeId);
    return c.json(done);
  });
}
