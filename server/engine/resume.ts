// May the next build of a task go on from the work the attempt before it kept? Only when that attempt was cut off: a usage
// limit, its time or money running out, a runner that was closing, or a computer that stopped answering. Also when it was
// to go on itself and the computer failed before its engineer started. After failed tests, a refused review, a broken
// change rule, a conflict or the owner's Stop the next one starts clean. What is needed is in the attempts, their model
// runs, the stored results of their build jobs and the task's story; the runner keeps the work itself.
import type { DatabaseSync } from 'node:sqlite';
import type { CleanStart } from '../../shared/runner-api.ts';

/**
 * At most this many attempts in a row go on from kept work, so that a bad start is not carried along for ever. An attempt
 * that neverStarted is stepped over: nothing was built on the work.
 */
export const MAX_RESUMED = 2;

/** SQL: has an engineer run for the attempt whose id `attemptId` names (a column, or a `?`)? */
const engineerRanSql = (attemptId: string) => `EXISTS (SELECT 1 FROM model_runs m WHERE m.attempt_id = ${attemptId} AND m.role = 'build')`;

export const engineerRan = (db: DatabaseSync, attemptId: string): boolean => !!db.prepare(`SELECT 1 WHERE ${engineerRanSql('?')}`).get(attemptId);

interface Earlier { outcome: string | null; ended_at: number | null; resume: number | null; built: string | null; resumed: number | null; cause: CleanStart | null; engineer: number }

/** The attempts of the task before attempt `n`, the newest first. */
const earlierThan = (db: DatabaseSync, taskId: string, n: number) => db.prepare(`SELECT a.outcome, a.ended_at, json_extract(j.payload, '$.resume') AS resume,
      json_extract(j.result, '$.outcome') AS built, json_extract(j.result, '$.resumed') AS resumed, json_extract(j.result, '$.clean_start') AS cause,
      ${engineerRanSql('a.id')} AS engineer
    FROM attempts a LEFT JOIN jobs j ON j.attempt_id = a.id AND j.kind = 'build' WHERE a.task_id=? AND a.n < ? ORDER BY a.n DESC`)
  .all(taskId, n) as unknown as Earlier[];

/**
 * Was to go on from kept work, and the computer failed before an engineer ran: the install failed, say, or the repository
 * could not be reached. The work is as it was. A lost attempt is not one of these: its engineer may have run unreported.
 */
const neverStarted = (a: Earlier) => a.outcome === 'env_failed' && !!a.resume && !a.engineer;

function cutOff(a: Earlier): boolean {
  if (a.outcome === 'limit' || a.outcome === 'lost' || neverStarted(a)) return true;
  // A runner that was closing reports its run as aborted. The owner's Stop takes the job away first, so it has no result.
  if (a.outcome === 'stopped') return a.built === 'aborted';
  // A run that ran out of time or money counts as a failed attempt, but nothing was tested.
  return a.outcome === 'checks_failed' && (a.built === 'timeout' || a.built === 'budget');
}

/** Is attempt `n` of the task to be sent `resume`? */
export function resumes(db: DatabaseSync, taskId: string, n: number): boolean {
  const earlier = earlierThan(db, taskId, n);
  const last = earlier[0];
  if (!last || !cutOff(last)) return false;
  const inARow = earlier.filter((a) => !neverStarted(a)).slice(0, MAX_RESUMED);
  if (inARow.length === MAX_RESUMED && inARow.every((a) => a.resume)) return false;
  // The owner may also have stopped the task after that attempt ended, while it waited for its turn.
  return !db.prepare("SELECT 1 FROM events WHERE task_id=? AND text_code='task_stopped' AND at >= ?").get(taskId, last.ended_at ?? 0);
}

/**
 * Why the kept work could not be used, as an earlier try found it for an engineer that then never started. That work is
 * not held for the tries after it, so the one that does start finds nothing kept, and the first reason is the true one.
 * Undefined when the tries right before attempt `n` found none.
 */
export function foundBefore(db: DatabaseSync, taskId: string, n: number): CleanStart | undefined {
  for (const a of earlierThan(db, taskId, n)) {
    // Work that was put back was saved again, so what is said of it starts anew.
    if (!neverStarted(a) || a.resumed) return undefined;
    if (a.cause && a.cause !== 'nothing_kept') return a.cause;
  }
  return undefined;
}
