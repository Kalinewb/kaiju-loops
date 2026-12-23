// Job logs (`<dataDir>/logs/<job id>/job.log`, written by report.ts) are removed 30 days after their work is finished,
// so that a loop that keeps running does not fill the disk. Only files are removed: no database row changes.
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { SAFE_ID } from '../../shared/runner-api.ts';
import { jobLogFolder, logsFolder } from './log-folder.ts';

const KEEP_MS = 30 * 24 * 60 * 60_000;

interface LogJob { state: string; ended_at: number | null; task_id: string | null; stage: string | null; stage_since: number | null }

const removeFolder = (path: string): void => rmSync(path, { recursive: true, force: true });

/** When the folder or anything in it was last written. A link counts as itself and is never followed. */
function lastWritten(path: string): number {
  const found = lstatSync(path);
  if (!found.isDirectory()) return found.mtimeMs;
  return readdirSync(path).reduce((newest, name) => Math.max(newest, lastWritten(join(path, name))), found.mtimeMs);
}

/** Whether this job's log is no longer needed. A job that has not ended, or whose task is still open, always keeps it. */
function finishedLongAgo(job: LogJob, now: number): boolean {
  const old = (at: number | null) => at !== null && now - at > KEEP_MS;
  if (job.state === 'queued' || job.state === 'leased' || !old(job.ended_at)) return false;
  return job.task_id === null || ((job.stage === 'merged' || job.stage === 'dropped') && old(job.stage_since));
}

/** Removes the log folders that are old enough. Never throws: what goes wrong is written to the error output. */
export function removeOldLogs(db: DatabaseSync, dataDir: string, now: number, remove: (path: string) => void = removeFolder): void {
  try {
    const logs = logsFolder(dataDir);
    // lstat, so that a link in place of the folder is not followed.
    if (!lstatSync(logs, { throwIfNoEntry: false })?.isDirectory()) return;
    const jobOf = db.prepare('SELECT j.state, j.ended_at, j.task_id, t.stage, t.stage_since FROM jobs j LEFT JOIN tasks t ON t.id = j.task_id WHERE j.id = ?');
    for (const name of readdirSync(logs)) {
      if (!SAFE_ID.test(name)) continue;
      const path = jobLogFolder(dataDir, name);
      try {
        if (!lstatSync(path).isDirectory()) continue;
        const job = jobOf.get(name) as LogJob | undefined;
        if (job ? finishedLongAgo(job, now) : now - lastWritten(path) > KEEP_MS) remove(path);
      } catch (e) {
        console.error(`Could not remove the old job log in ${path}`, e);
      }
    }
  } catch (e) {
    console.error('Could not remove old job logs', e);
  }
}
