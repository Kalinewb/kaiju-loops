// Sample data in one place, for the route (server/routes/sample.ts) and the command line: one step that fills all of it
// and one that takes all of it away. The rows themselves come from sample-projects.ts, sample-board.ts, sample-runs.ts
// and sample-talk.ts.
import type { DatabaseSync } from 'node:sqlite';
import { words } from '../../shared/words.ts';
import { transaction } from '../db.ts';
import { addSampleBoard } from './sample-board.ts';
import { addSampleProjects, readSampleMarker } from './sample-projects.ts';
import { addSampleRuns } from './sample-runs.ts';
import { addSampleTalk } from './sample-talk.ts';

export { removeSampleData, sampleIsPresent } from './sample-projects.ts';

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

/** Adds all the sample data, all or nothing, with every time counted back from `now`. */
export function fillSampleData(db: DatabaseSync, now: number): SampleFill {
  return transaction(db, () => {
    if (!addSampleProjects(db, now).added) return { added: false, projects: 0, tasks: 0, note: words('sample_present') };
    // In this order: the past runs and what people read are about the tasks of the board.
    addSampleBoard(db, now);
    addSampleRuns(db, now);
    addSampleTalk(db, now);
    const counts = sampleCounts(db);
    return { added: true, ...counts, note: words('sample_filled', { n: counts.projects, count: counts.tasks }) };
  });
}
