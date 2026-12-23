// May the next build of a task go on from the work the attempt before it kept? Only when that attempt was cut off: a usage
// limit, its time or money running out, a runner that was closing, or a computer that stopped answering. After failed
// tests, a refused review, a broken change rule, a conflict or the owner's Stop the next one starts clean. What is needed
// is in the attempts, the stored results of their build jobs and the task's story; the runner keeps the work itself.
import type { DatabaseSync } from 'node:sqlite';

/** At most this many attempts in a row go on from kept work, so that a bad start is not carried along for ever. */
export const MAX_RESUMED = 2;

interface Earlier { outcome: string | null; ended_at: number | null; resume: number | null; built: string | null }

function cutOff(a: Earlier): boolean {
  if (a.outcome === 'limit' || a.outcome === 'lost') return true;
  // A runner that was closing reports its run as aborted. The owner's Stop takes the job away first, so it has no result.
  if (a.outcome === 'stopped') return a.built === 'aborted';
  // A run that ran out of time or money counts as a failed attempt, but nothing was tested.
  return a.outcome === 'checks_failed' && (a.built === 'timeout' || a.built === 'budget');
}

/** Is attempt `n` of the task to be sent `resume`? */
export function resumes(db: DatabaseSync, taskId: string, n: number): boolean {
  const earlier = db.prepare(`SELECT a.outcome, a.ended_at, json_extract(j.payload, '$.resume') AS resume, json_extract(j.result, '$.outcome') AS built
    FROM attempts a LEFT JOIN jobs j ON j.attempt_id = a.id AND j.kind = 'build' WHERE a.task_id=? AND a.n < ? ORDER BY a.n DESC LIMIT ?`)
    .all(taskId, n, MAX_RESUMED) as unknown as Earlier[];
  const last = earlier[0];
  if (!last || !cutOff(last)) return false;
  if (earlier.length === MAX_RESUMED && earlier.every((a) => a.resume)) return false;
  // The owner may also have stopped the task after that attempt ended, while it waited for its turn.
  return !db.prepare("SELECT 1 FROM events WHERE task_id=? AND text_code='task_stopped' AND at >= ?").get(taskId, last.ended_at ?? 0);
}
