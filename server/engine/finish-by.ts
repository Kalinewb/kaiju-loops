// A loop that goes fast has a Finish-by date. Once the date has come it starts nothing new: with a task still started it is
// 'stopping' (settleStoppingLoop ends it), otherwise it is 'stopped'. Either way its reason is `loop_finished`. This is the
// engine's own move, so it leaves no Undo line. A loop the owner starts again after the date is not finished again.
import type { DatabaseSync } from 'node:sqlite';
import { dayMonth } from '../../shared/day-month.ts';
import { words } from '../../shared/words.ts';
import { hasStartedTask } from './apply.ts';
import { systemEvent } from './system-event.ts';

/** Moves every running fast loop whose Finish-by date has come; returns the ids of the projects it moved. Call inside a transaction. */
export function finishDueLoops(db: DatabaseSync, now: number): string[] {
  const due = db.prepare(`SELECT project_id, finish_by FROM loops
    WHERE id=project_id AND state='running' AND goal='fast' AND finish_by IS NOT NULL AND ? >= finish_by AND (started_at IS NULL OR started_at < finish_by)`)
    .all(now) as { project_id: string; finish_by: number }[];
  for (const loop of due) {
    const w = words('loop_finished', { finishBy: dayMonth(loop.finish_by) });
    const state = hasStartedTask(db, loop.project_id) ? 'stopping' : 'stopped';
    db.prepare("UPDATE loops SET state=?, state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template' WHERE id=?")
      .run(state, w.code, w.tech, w.plain, loop.project_id);
    systemEvent(db, { at: now, projectId: loop.project_id, taskId: null, kind: 'loop', text: w, data: { state } });
  }
  return due.map((l) => l.project_id);
}
