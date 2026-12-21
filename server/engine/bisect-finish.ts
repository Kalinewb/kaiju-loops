// What a finished bisect job leaves behind (KL-019 / KL-018). The runner looked for the task that broke the main line
// and, when it was sure, took its change back out. Here that becomes records: the red run learns its culprit and its
// revert, the project's story gets one line saying how it ended, and a reverted task goes back to ready and its event keeps what failed,
// so its next attempt can do better. Every ending, good or bad, says so in words. Written in the style of finishBatch:
// direct writes inside finishWork's transaction.
import { randomUUID } from 'node:crypto';
import type { BisectJobResult } from '../../shared/runner-api.ts';
import { BISECT_CODES, words } from '../../shared/words.ts';
import { record } from '../changes.ts';
import { eventRow, getTask, setPhase } from './apply.ts';
import type { EngineContext, Outbox } from './context.ts';
import type { JobRow } from './jobs.ts';

/** The most of the failing command and its output that a reverted task's event carries. */
export const HINT_MAX_CHARS = 4000;

interface Ended { code: string; detail: string | undefined; culprit: string | null; revertSha: string | null; suspects: string[]; failed?: { cmd: string; output_tail: string } }

/** What the runner said, as one ending: the last step's code (one this product has words for, or 'error') and the facts. */
function ending(done: { error: string } | { result: BisectJobResult }): Ended {
  const none = { culprit: null, revertSha: null, suspects: [] as string[] };
  if ('error' in done) return { code: 'error', detail: undefined, ...none };
  const r = done.result;
  if (r.outcome === 'not_run') return { code: 'could_not_run', detail: r.detail, ...none };
  const last = r.outcomes[r.outcomes.length - 1];
  const known = (BISECT_CODES as readonly string[]).includes(last.code);
  return {
    code: known ? last.code : 'error', detail: last.tech, culprit: r.culprit, revertSha: r.revert_sha, suspects: r.suspects,
    ...(r.failed ? { failed: { cmd: r.failed.cmd, output_tail: r.failed.output_tail } } : {}),
  };
}

/** What failed on the red main line, for the task's next attempt: the command and the end of its output, 4000 characters in all. */
export function failureHint(failed: { cmd: string; output_tail: string }): string {
  const head = `Your last change was merged, then the whole test suite failed on the main line, so the change was taken back out. The command that failed: ${failed.cmd}\nThe end of its output:\n`;
  if (head.length >= HINT_MAX_CHARS) return head.slice(0, HINT_MAX_CHARS);
  const room = HINT_MAX_CHARS - head.length;
  return head + (failed.output_tail.length > room ? failed.output_tail.slice(failed.output_tail.length - room) : failed.output_tail);
}

/**
 * A bisect job ended: the runner's result, or an error (the runner itself failed). Writes one project event saying how it
 * ended, notes the culprit and its revert on the red run, and, only when the culprit's change was really taken back out
 * of the main line, puts that merged task back to ready. Every other ending changes no task. Texts always come from
 * shared/words.ts; the runner's own text is only the technical detail.
 */
export function finishBisect(ctx: EngineContext, ob: Outbox, job: JobRow, done: { error: string } | { result: BisectJobResult }): void {
  const { db } = ctx;
  const now = ctx.now();
  // The first finish ends the job; a second one must not write a second line, whoever calls.
  if (db.prepare("SELECT 1 FROM events WHERE project_id=? AND task_id IS NULL AND kind IN ('red','reverted') AND json_extract(data, '$.job_id') = ?").get(job.project_id, job.id)) return;
  const end = ending(done);
  const text = words(end.code, { detail: end.detail });
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(job.project_id) as { key: string };

  const red = (JSON.parse(job.payload) as { red?: string }).red;
  const batch = red === undefined ? undefined : db.prepare("SELECT * FROM batches WHERE project_id=? AND ended_at IS NOT NULL AND result='red' AND sha=? ORDER BY ended_at DESC, started_at DESC, rowid DESC LIMIT 1")
    .get(job.project_id, red) as ({ id: string; culprit_task_id: string | null; revert_sha: string | null } & Record<string, unknown>) | undefined;
  // The culprit must be a task of this project: the run's column is a reference, and another project's task is not ours to touch.
  const culprit = end.culprit === null ? undefined : getTask(db, end.culprit);
  const known = culprit && culprit.project_id === job.project_id ? culprit : undefined;

  if (batch && known) {
    const revertSha = end.revertSha ?? batch.revert_sha;
    if (batch.culprit_task_id !== known.id || batch.revert_sha !== revertSha) {
      db.prepare('UPDATE batches SET culprit_task_id=?, revert_sha=? WHERE id=?').run(known.id, revertSha, batch.id);
      record(db, { actor: 'system', via: 'engine', table: 'batches', rowId: batch.id, before: batch, after: db.prepare('SELECT * FROM batches WHERE id=?').get(batch.id) as Record<string, unknown> });
    }
  }

  let taskChanged = false;
  if (end.code === 'reverted' && known && known.stage === 'merged' && end.revertSha) {
    // The owner's hint stays the owner's. What the machine learned goes on the 'reverted' event, and shows as what happened.
    db.prepare("UPDATE tasks SET stage='ready', stage_since=?, merged_at=NULL, merged_sha=NULL, updated_at=? WHERE id=?").run(now, now, known.id);
    setPhase(db, known, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, now);
    eventRow(db, {
      at: now, projectId: known.project_id, taskId: known.id, actorKind: 'system', actorId: null, kind: 'reverted',
      text: { code: 'reverted', params: {} }, data: { job_id: job.id, batch_id: batch?.id ?? null, revert_sha: end.revertSha, merged_sha: known.merged_sha ?? null,
        // Kept so a later bisect can still place the original move in the main line's list of moves (see bisect-moves.ts).
        merged_at: known.merged_at ?? null,
        ...(end.failed ? { failure: failureHint(end.failed) } : {}) },
    });
    record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: known.id, before: known as Record<string, unknown>, after: getTask(db, known.id) as Record<string, unknown> });
    taskChanged = true;
  }

  db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by, data) VALUES (?,?,?,NULL,'system',?,?,?,?,'template',?)")
    .run(randomUUID(), now, job.project_id, end.code === 'reverted' ? 'reverted' : 'red', text.code, text.tech, text.plain,
      JSON.stringify({ job_id: job.id, batch_id: batch?.id ?? null, culprit: end.culprit, revert_sha: end.revertSha, suspects: end.suspects }));
  if (taskChanged) ob.add('tasks', key);
  ob.add('events', key);
}
