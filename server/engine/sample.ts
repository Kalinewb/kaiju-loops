// Sample data in one place, for the route (server/routes/sample.ts) and the command line: one step that fills all of it
// and one that takes all of it away. The rows themselves come from sample-projects.ts, sample-board.ts, sample-runs.ts
// and sample-talk.ts; sample-live.ts makes one of the projects run.
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { words } from '../../shared/words.ts';
import { details, transaction } from '../db.ts';
import { addSampleBoard } from './sample-board.ts';
import { addLiveSample, stopLiveSample } from './sample-live.ts';
import { addSampleProjects, readSampleMarker, removeSampleData as removeSampleRows, sampleIsPresent } from './sample-projects.ts';
import { addSampleRuns } from './sample-runs.ts';
import { addSampleTalk } from './sample-talk.ts';

export { sampleIsPresent } from './sample-projects.ts';

export interface SampleCounts { projects: number; tasks: number }

/** What a fill did. `note` says it in both wordings; nothing was added when `added` is false. */
export interface SampleFill extends SampleCounts { added: boolean; note: ReturnType<typeof words> }

/**
 * Keeps that the question "should a first start fill the sample data?" is answered. The record is never deleted, also not
 * when the sample data is removed, so that sample data the owner took away never comes back by itself.
 */
export function recordSampleChoice(db: DatabaseSync): void {
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('sample_first_start', '1')").run();
}

/** How many sample projects there are now, and how many tasks they hold. */
export function sampleCounts(db: DatabaseSync): SampleCounts {
  const ids = JSON.stringify(readSampleMarker(db)?.projects ?? []);
  const rows = (table: 'projects' | 'tasks', column: 'id' | 'project_id'): number =>
    (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`).get(ids) as { n: number }).n;
  return { projects: rows('projects', 'id'), tasks: rows('tasks', 'project_id') };
}

/**
 * Makes one sample project run, once the data is in. Data held only in memory has no folder for it. A machine that cannot
 * do it (no git) still gets the sample data. A running server tries again after a pause, and so does one started later.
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
    recordSampleChoice(db);
    const counts = sampleCounts(db);
    return { added: true, ...counts, note: words('sample_filled', { n: counts.projects, count: counts.tasks }) };
  });
  if (filled.added) makeLive(db, now);
  return filled;
}

/**
 * Run when VibMngr starts, and it acts once for each data folder: an installation that already has a password, so one
 * that was in use before, gets the sample data. A new one stays empty. A fill that fails is not recorded, so the next
 * start tries again. Returns whether it filled.
 */
export function fillOnFirstStart(db: DatabaseSync, { hasPassword, now, fill = fillSampleData }: {
  hasPassword: boolean; now: number; fill?: typeof fillSampleData;
}): boolean {
  if (db.prepare("SELECT 1 FROM settings WHERE key='sample_first_start'").get()) return false;
  if (!hasPassword || sampleIsPresent(db)) {
    recordSampleChoice(db);
    return false;
  }
  try {
    // The fill records the choice in its own transaction. No transaction around this call: the live project is made after it.
    const { added } = fill(db, now);
    recordSampleChoice(db);
    return added;
  } catch (e) {
    console.error(`The sample data could not be added, so VibMngr will try again at its next start.\n${details(e)}`);
    return false;
  }
}

/**
 * Takes all the sample data away. The sample runner and its timer stop first, then the rows go, then the scratch folder.
 * Returns false when there was no sample data.
 */
export function removeSampleData(db: DatabaseSync): boolean {
  const live = stopLiveSample(db);
  try {
    const removed = transaction(db, () => {
      const gone = removeSampleRows(db);
      // Also for data filled before the record existed.
      if (gone) recordSampleChoice(db);
      return gone;
    });
    if (removed) live.discard();
    return removed;
  } finally {
    live.resume();
  }
}
