// A loop that goes fast has a Finish-by date. Once the date has come it starts nothing new: with a task still started it is
// 'stopping' (settleStoppingLoop ends it), otherwise it is 'stopped'. Either way its reason is `loop_finished`. This is the
// engine's own move, so it leaves no Undo line. A loop the owner starts again after the date is not finished again.
//
// The team's checking loops belong to Build (server/engine/team.ts), so the fast ones end with it, by Build's date.
import type { DatabaseSync } from 'node:sqlite';
import { dayMonth } from '../../shared/day-month.ts';
import { words } from '../../shared/words.ts';
import { hasStartedTask } from './apply.ts';
import { systemEvent } from './system-event.ts';
import { WORK_JOBS } from './project-loops.ts';

const SET = "UPDATE loops SET state=?, state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template' WHERE id=?";

/**
 * Moves every running fast loop whose Finish-by date has come, then stops the team's fast checking loops of a Build loop
 * that has finished; returns the ids of the projects it moved, each once. Call inside a transaction.
 */
export function finishDueLoops(db: DatabaseSync, now: number): string[] {
  const due = db.prepare(`SELECT id, project_id, finish_by FROM loops
    WHERE job IN ${WORK_JOBS} AND state='running' AND goal='fast' AND finish_by IS NOT NULL AND ? >= finish_by AND (started_at IS NULL OR started_at < finish_by)`)
    .all(now) as { id: string; project_id: string; finish_by: number }[];
  for (const loop of due) {
    const w = words('loop_finished', { finishBy: dayMonth(loop.finish_by) });
    const state = hasStartedTask(db, loop.project_id, loop.id) ? 'stopping' : 'stopped';
    db.prepare(SET).run(state, w.code, w.tech, w.plain, loop.id);
    systemEvent(db, { at: now, projectId: loop.project_id, taskId: null, kind: 'loop', text: w, data: { state } });
  }
  // Not only the loops moved above: a Build loop may have finished earlier. A check has nothing to finish, so it is
  // 'stopped' also while Build is 'stopping'. One the owner started after the date goes on. No history line: Build's says it.
  const checks = db.prepare(`SELECT c.id, c.project_id, b.finish_by FROM loops c JOIN loops b ON b.id=c.project_id
    WHERE c.of_team=1 AND c.job='check' AND c.state='running' AND c.goal='fast'
      AND b.state IN ('stopping','stopped') AND b.state_reason_code='loop_finished' AND ? >= b.finish_by
      AND (c.started_at IS NULL OR c.started_at < b.finish_by)`)
    .all(now) as { id: string; project_id: string; finish_by: number }[];
  for (const check of checks) {
    const w = words('loop_finished', { finishBy: dayMonth(check.finish_by) });
    db.prepare(SET).run('stopped', w.code, w.tech, w.plain, check.id);
  }
  return [...new Set([...due, ...checks].map((l) => l.project_id))];
}
