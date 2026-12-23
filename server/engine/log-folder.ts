// Where the server keeps job logs: `<dataDir>/logs/<job id>/job.log`. These build paths only: no reading, no writing,
// no checks, so the caller makes sure of the job id first. report.ts writes what a machine sends, routes/job-log.ts
// reads it, and old-logs.ts (30 days after the work is finished) and sample-live.ts (sample jobs) remove the folders.
import { join } from 'node:path';

/** The folder that holds every job's log folder. */
export const logsFolder = (dataDir: string): string => join(dataDir, 'logs');

/** One job's own folder. */
export const jobLogFolder = (dataDir: string, jobId: string): string => join(logsFolder(dataDir), jobId);

/** One job's log. */
export const jobLogFile = (dataDir: string, jobId: string): string => join(jobLogFolder(dataDir, jobId), 'job.log');
