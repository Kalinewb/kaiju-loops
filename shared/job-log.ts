// GET /api/jobs/:id/log: the end of what the machine sent of a job's log (a card's "Open the log").
// Pure types and the one limit, shared by the server and the web app. No I/O.

/** The most the answer's `text` holds: the last 64 KB of the log. */
export const JOB_LOG_TAIL_BYTES = 64 * 1024;

export interface JobLog {
  /** The end of the log, at most JOB_LOG_TAIL_BYTES bytes. It never begins in the middle of a line or of a character. */
  text: string;
  /** The byte offset where `text` starts: 0 when the whole log fits. */
  from: number;
  /** The whole log's size in bytes. */
  size: number;
  /** True when the job is neither queued nor leased: nothing more will be added. */
  done: boolean;
}
