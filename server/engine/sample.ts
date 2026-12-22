// Sample data in one place, for the route (server/routes/sample.ts) and the command line: one step that fills all of it
// and one that takes all of it away. The rows themselves come from sample-projects.ts, sample-board.ts, sample-runs.ts
// and sample-talk.ts; sample-live.ts makes one of the projects run.
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { words } from '../../shared/words.ts';
import { details, transaction } from '../db.ts';
import { addSampleBoard } from './sample-board.ts';
import { addLiveSample, stopLiveSample } from './sample-live.ts';
import { addSampleProjects, readSampleMarker, removeSampleData as removeSampleRows } from './sample-projects.ts';
import { addSampleRuns } from './sample-runs.ts';
import { addSampleTalk } from './sample-talk.ts';

export { sampleIsPresent } from './sample-projects.ts';

export interface SampleCounts { projects: number; tasks: number }

/** What a fill did. `note` says it in both wordings; nothing was added when `added` is false. */
export interface SampleFill extends SampleCounts { added: boolean; note: ReturnType<typeof words> }

/** How many sample projects there are now, and how many tasks they hold. */
export function sampleCounts(db: DatabaseSync): SampleCounts {
  const ids = JSON.stringify(readSampleMarker(db)?.projects ?? []);
  const rows = (table: 'projects' | 'tasks', column: 'id' | 'project_id'): number =>
    (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`).get(ids) as { n: number }).n;
  return { projects: rows('projects', 'id'), tasks: rows('tasks', 'project_id') };
}

/**
 * Makes one sample project run, once the data is in. Data held only in memory has no folder for it. A machine that cannot
 * do it (no git) still gets the sample data, and the server tries again when it next starts.
 */
function makeLive(db: DatabaseSync, now: number): void {
  const file = db.location();
  if (!file) return;
  try { addLiveSample(db, dirname(file), now); }
  catch (e) { console.warn(`The sample data was added, but its live project could not be started, so it stands still.\n${details(e)}`); }
}

/** Adds all the sample data, all or nothing, with every time counted back from `now`, and then starts its live project. */
export function fillSampleData(db: DatabaseSync, now: number): SampleFill {
  const filled = transaction(db, (): SampleFill => {
    if (!addSampleProjects(db, now).added) return { added: false, projects: 0, tasks: 0, note: words('sample_present') };
    // In this order: the past runs and what people read are about the tasks of the board.
    addSampleBoard(db, now);
    addSampleRuns(db, now);
    addSampleTalk(db, now);
    const counts = sampleCounts(db);
    return { added: true, ...counts, note: words('sample_filled', { n: counts.projects, count: counts.tasks }) };
  });
  if (filled.added) makeLive(db, now);
  return filled;
}

/**
 * Takes all the sample data away. The sample runner and its timer stop first, then the rows go, then the scratch folder.
 * Returns false when there was no sample data.
 */
export function removeSampleData(db: DatabaseSync): boolean {
  const live = stopLiveSample(db);
  try {
    const removed = removeSampleRows(db);
    if (removed) live.discard();
    return removed;
  } finally {
    live.resume();
  }
}
