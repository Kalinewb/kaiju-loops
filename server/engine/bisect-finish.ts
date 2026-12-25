// What a finished bisect job leaves behind (KL-019 / KL-018). The runner looked for the task that broke the main line
// and, when it was sure, took its change back out. Here that becomes records: the red run learns its culprit and its
// revert, the project's story gets one line saying how it ended, and a reverted task goes back to ready and its event keeps what failed,
// so its next attempt can do better. A done part of the plan that the task builds is open again. A job that only looked
// for an earlier revert (`only_look`) ends the same way; what failed then comes from the earlier job of that red commit.
// Every ending, good or bad, says so in words. Written in the style of finishBatch: direct writes inside finishWork's
// transaction.
import type { DatabaseSync } from 'node:sqlite';
import type { BisectJobResult } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import { record } from '../changes.ts';
import { eventRow, getTask, setPhase } from './apply.ts';
import { MAX_BISECT_JOBS, endingOf, gotNowhere, searchesOf } from './bisect-job.ts';
import type { PastJob } from './bisect-job.ts';
import type { EngineContext, Outbox } from './context.ts';
import type { JobRow } from './jobs.ts';
// Loading this also registers the Undo of a part opened again here.
import { readColumns, writeColumns } from './plan-items.ts';
import { systemEvent } from './system-event.ts';

/** The most of the failing command and its output that a reverted task's event carries. */
export const HINT_MAX_CHARS = 4000;

interface Ended { code: string; detail: string | undefined; culprit: string | null; revertSha: string | null; suspects: string[]; failed?: { cmd: string; output_tail: string } }

/** What the runner said, as one ending: the last step's code as the runner sent it (the report route has already refused any that is not a way a bisect ends) and the facts. */
function ending(done: { error: string } | { result: BisectJobResult }): Ended {
  const none = { culprit: null, revertSha: null, suspects: [] as string[] };
  if ('error' in done) return { code: 'error', detail: undefined, ...none };
  const r = done.result;
  if (r.outcome === 'not_run') return { code: 'could_not_run', detail: r.detail, ...none };
  const last = r.outcomes[r.outcomes.length - 1];
  return {
    code: last.code, detail: last.tech, culprit: r.culprit, revertSha: r.revert_sha, suspects: r.suspects,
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
 * What failed on the red commit, from the job before this one that named the same culprit and says it. A job that only
 * looks for a revert runs no test, so it has nothing of its own to say.
 */
function earlierFailed(db: DatabaseSync, job: JobRow, red: string, culprit: string): Ended['failed'] {
  const rows = db.prepare("SELECT result FROM jobs WHERE kind='bisect' AND project_id=? AND state='done' AND id<>? AND json_extract(payload, '$.red') = ? ORDER BY ended_at DESC, rowid DESC")
    .all(job.project_id, job.id, red) as { result: string | null }[];
  for (const row of rows) {
    try {
      const r = JSON.parse(row.result ?? 'null') as { culprit?: unknown; failed?: { cmd?: unknown; output_tail?: unknown } } | null;
      if (r?.culprit === culprit && typeof r.failed?.cmd === 'string' && typeof r.failed.output_tail === 'string') return { cmd: r.failed.cmd, output_tail: r.failed.output_tail };
    } catch { /* a result that cannot be read says nothing */ }
  }
  return undefined;
}

/**
 * When the revert a look found was pushed: the end of the newest earlier search of that red commit that ended
 * 'revert_unknown'. The main line's moves are ordered by it (bisect-moves.ts), since tasks may have merged between that
 * push and the look.
 */
function pushedAt(db: DatabaseSync, projectId: string, red: string): number | undefined {
  const rows = db.prepare(`SELECT id, state, result, ended_at FROM jobs WHERE kind='bisect' AND project_id=? AND state='done' AND json_extract(payload, '$.red') = ?
    AND json_extract(payload, '$.only_look') IS NULL ORDER BY ended_at DESC, rowid DESC`).all(projectId, red) as unknown as PastJob[];
  return rows.find((j) => endingOf(j) === 'revert_unknown')?.ended_at ?? undefined;
}

/**
 * Opens again the part of the plan this task builds, when that part is done, with a line in the undo log, and returns it:
 * the task's work is no longer in the main line. The limit on open items is one on adding, so it is not asked here. The
 * line is also why the part is marked done again only after a task of it was merged later (roles/goals.ts).
 */
function reopenPart(db: DatabaseSync, projectId: string, taskId: string): { id: string; text: string } | undefined {
  const part = db.prepare(`SELECT i.id, i.text FROM task_plan_items l JOIN plan_items i ON i.id=l.plan_item_id
    WHERE l.task_id=? AND i.project_id=? AND i.kind='part' AND i.state='done'`).get(taskId, projectId) as { id: string; text: string } | undefined;
  if (!part) return undefined;
  const before = readColumns(db, part.id, ['state'])!;
  writeColumns(db, part.id, { state: 'open' });
  record(db, { actor: 'system', via: 'engine', table: 'plan_item_state', rowId: part.id, before, after: { state: 'open' } });
  return part;
}

/**
 * A bisect job ended: the runner's result, or an error (the runner itself failed). Writes one project event saying how it
 * ended, notes the culprit and its revert on the red run, and, only when the culprit's change was really taken back out
 * of the main line, puts that merged task back to ready and opens the done part of the plan it builds, with an event of the
 * project. Every other ending changes no task and no part, and so does a look that finds the revert of a task merged
 * again since that red run. A search that got no further after one that ended
 * 'revert_unknown' says what that one said: it is not known whether the change is out. Texts always come from
 * shared/words.ts; the runner's own text is only the technical detail.
 */
export function finishBisect(ctx: EngineContext, ob: Outbox, job: JobRow, done: { error: string } | { result: BisectJobResult }): void {
  const { db } = ctx;
  const now = ctx.now();
  // The first finish ends the job; a second one must not write a second line, whoever calls.
  if (db.prepare("SELECT 1 FROM events WHERE project_id=? AND task_id IS NULL AND kind IN ('red','reverted') AND json_extract(data, '$.job_id') = ?").get(job.project_id, job.id)) return;
  const end = ending(done);
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(job.project_id) as { key: string };

  const { red, only_look: onlyLook } = JSON.parse(job.payload) as { red?: string; only_look?: string };
  // A search that got no further says nothing about an earlier push that could not be checked: the story must not claim
  // that nothing was taken out. The technical words stay this search's own.
  const searches = red === undefined ? [] : searchesOf(db, job.project_id, red);
  const unknown = gotNowhere(end.code) && searches.some((j) => j.id !== job.id && endingOf(j) === 'revert_unknown');
  const text = words(unknown ? 'revert_unknown' : end.code, { detail: end.detail ?? end.code, last: searches.length >= MAX_BISECT_JOBS });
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

  // A look comes later than the search did: a task merged again in between holds a new change, which is not ours to reopen.
  const mergedAgain = onlyLook !== undefined && batch !== undefined && Number(known?.merged_at) > Number(batch.started_at);
  // The events keep their own time, which is when this was found out.
  const placedAt = onlyLook !== undefined && red !== undefined ? pushedAt(db, job.project_id, red) : undefined;
  const placed = placedAt === undefined ? {} : { placed_at: placedAt };
  let taskChanged = false;
  let reopened: { id: string; text: string } | undefined;
  if (end.code === 'reverted' && known && known.stage === 'merged' && end.revertSha && !mergedAgain) {
    const failed = end.failed ?? (onlyLook !== undefined && red !== undefined ? earlierFailed(db, job, red, known.id) : undefined);
    // The owner's hint stays the owner's. What the machine learned goes on the 'reverted' event, and shows as what happened.
    db.prepare("UPDATE tasks SET stage='ready', stage_since=?, merged_at=NULL, merged_sha=NULL, updated_at=? WHERE id=?").run(now, now, known.id);
    setPhase(db, known, { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } }, now);
    eventRow(db, {
      at: now, projectId: known.project_id, taskId: known.id, actorKind: 'system', actorId: null, kind: 'reverted',
      text: { code: 'reverted', params: {} }, data: { job_id: job.id, batch_id: batch?.id ?? null, revert_sha: end.revertSha, merged_sha: known.merged_sha ?? null,
        // Kept so a later bisect can still place the original move in the main line's list of moves (see bisect-moves.ts).
        merged_at: known.merged_at ?? null, ...placed,
        ...(failed ? { failure: failureHint(failed) } : {}) },
    });
    record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: known.id, before: known as Record<string, unknown>, after: getTask(db, known.id) as Record<string, unknown> });
    taskChanged = true;
    reopened = reopenPart(db, known.project_id, known.id);
  }

  systemEvent(db, { at: now, projectId: job.project_id, taskId: null, kind: end.code === 'reverted' ? 'reverted' : 'red', text,
    data: { job_id: job.id, batch_id: batch?.id ?? null, culprit: end.culprit, revert_sha: end.revertSha, suspects: end.suspects, ...(end.code === 'reverted' ? placed : {}) } });
  // After the line that says how the search ended, which is why the part is open.
  if (reopened) {
    systemEvent(db, { at: now, projectId: job.project_id, taskId: null, kind: 'moved', text: words('plan_part_reopened', { id: reopened.id, task: end.culprit!, part: reopened.text }), data: { item: reopened.id } });
    ob.add('plan', key);
  }
  if (taskChanged) ob.add('tasks', key);
  ob.add('events', key);
}
