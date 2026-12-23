// GET /api/jobs/:id/log: the end of what the machine sent of a job's log, for a card's "Open the log".
// The machine's pieces are stored by the runner route under `<dataDir>/logs/<job id>/job.log` (server/engine/report.ts).
// The file is chosen by the job's own row, never by the text in the address: the id is looked up in the jobs table
// first and the path is built from the row's id. Only the tail is read from the disk, never the whole file.
// The text was cleaned of secrets by the machine before it was sent; nothing is added to it and nothing is logged here.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { Hono } from 'hono';
import { JOB_LOG_TAIL_BYTES } from '../../shared/job-log.ts';
import type { JobLog } from '../../shared/job-log.ts';
import { SAFE_ID } from '../../shared/runner-api.ts';
import type { EngineContext } from '../engine/context.ts';
import { getJob } from '../engine/jobs.ts';
import { jobLogFile } from '../engine/log-folder.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

export { JOB_LOG_TAIL_BYTES };

const NEWLINE = 0x0a;
/** A UTF-8 continuation byte (10xxxxxx): it can only be the inside of a character, never its start. */
const isContinuation = (b: number) => (b & 0xc0) === 0x80;

/** Where the text starts inside a tail that was cut out of a longer log: after its first line break, else at a whole character. */
function startInTail(tail: Buffer): number {
  const lineBreak = tail.indexOf(NEWLINE);
  if (lineBreak >= 0) return lineBreak + 1;
  let i = 0;
  while (i < tail.length && isContinuation(tail[i])) i++;
  return i;
}

/** The end of the file at `file`, read from the disk by byte range. A file that is not there yet is an empty log. */
function readTail(file: string): { text: string; from: number; size: number } {
  let fd: number;
  try { fd = openSync(file, 'r'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', from: 0, size: 0 };
    throw e;
  }
  try {
    const size = fstatSync(fd).size;
    const begin = Math.max(0, size - JOB_LOG_TAIL_BYTES);
    const buf = Buffer.alloc(size - begin);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, begin + got);
      if (n === 0) break;
      got += n;
    }
    const tail = buf.subarray(0, got);
    const skip = begin === 0 ? 0 : startInTail(tail);
    return { text: tail.subarray(skip).toString('utf8'), from: begin + skip, size };
  } finally { closeSync(fd); }
}

export function jobLogRoutes(app: Hono<Env>, ctx: EngineContext): void {
  app.get('/api/jobs/:id/log', (c) => {
    const id = c.req.param('id');
    const job = SAFE_ID.test(id) ? getJob(ctx.db, id) : undefined;
    if (!job) throw refusal(404, 'job_log_no_job');
    if (!ctx.dataDir) throw refusal(503, 'runner_log_no_place');
    const { text, from, size } = readTail(jobLogFile(ctx.dataDir, job.id));
    return c.json({ text, from, size, done: job.state !== 'queued' && job.state !== 'leased' } satisfies JobLog);
  });
}
