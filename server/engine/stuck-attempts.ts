// The attempts the stuck check (shared/stuck.ts) judges a task by, for the card on Now, the task's detail and the
// lead's prompt alike.
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { FAILURE_CODE } from '../insights.ts';

/**
 * A prepared read of one task's attempts (`.all(taskId)`): n, outcome, counted, fail_code, oldest first. A merge
 * stores 'conflict' for every change it sends back, so that code becomes the kind FAILURE_CODE reads from the merge
 * result: different reasons are not "the same failure". Every other code, and an empty one, is given as stored. A
 * merge result that is not readable at all leaves the plain 'conflict', because reading into it would throw.
 */
export function stuckAttemptsReader(db: DatabaseSync): StatementSync {
  return db.prepare(`SELECT a.n, a.outcome, a.counted,
      CASE WHEN a.fail_code = 'conflict' AND NOT EXISTS (SELECT 1 FROM jobs d
          WHERE d.task_id = a.task_id AND d.attempt_id = a.id AND d.kind = 'merge' AND NOT json_valid(d.result))
        THEN ${FAILURE_CODE} ELSE a.fail_code END AS fail_code
    FROM attempts a WHERE a.task_id = ? ORDER BY a.n`);
}
