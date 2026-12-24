// Puts a safety copy back: the data becomes what it was when the copy was made, after a copy of how it is now has been
// kept. What lets people and computers in (the password, logins, access tokens, joined machines) stays as it is now, and
// nothing of the copy's unfinished work runs again: its loops are stopped and its jobs ended, so that an old state is
// never merged or released by itself. The server need not restart: the rows are copied from the attached file.
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StreamMessage, Words } from '../shared/api.ts';
import { dayMonthYear } from '../shared/day-month.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { words } from '../shared/words.ts';
import { safetyCopy } from './backup.ts';
import { NewerDataError, openDb, transaction, userVersion } from './db.ts';
import type { EngineContext } from './engine/context.ts';
import { expireLeases } from './engine/leases.ts';
import { LIVE_FOLDER, stopLiveSample } from './engine/sample-live.ts';
import { readSampleMarker, sampleMachines } from './engine/sample-projects.ts';
import type { SampleMarker } from './engine/sample-projects.ts';
import { systemEvent } from './engine/system-event.ts';
import { HttpError } from './http/errors.ts';
import { refusal } from './http/refusal.ts';
import { removeOldRestoreCopies } from './old-restore-copies.ts';

/** The file a copy is read from while it is put back, with what SQLite keeps beside it. One left by a crash goes. */
const RESTORING = /^\.restoring-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db(-journal|-wal|-shm)?$/;

/** Tables that keep the rows of now: who may get in, how the owner likes the screens, and how much was used. */
const AS_NOW = new Set(['users', 'sessions', 'prefs', 'api_tokens', 'limit_samples']);
/** Tables that keep the rows of now and get the copy's rows that are missing. */
const BOTH = new Set(['machines', 'providers', 'machine_providers', 'settings']);

/** Every topic of the live stream. The type makes a new one show up here. */
const TOPICS: Record<StreamMessage['topic'], true> = { tasks: true, questions: true, events: true, loops: true, machines: true, providers: true, plan: true, prefs: true };

export interface CopyBack {
  /** The name of the safety copy made of the data as it was just before. */
  kept: string;
  /** How many loops were stopped. */
  stopped: number;
  note: Words & { code: string };
}

/** Removes a file if it can; what cannot be removed is only logged. */
function remove(path: string): void {
  try { rmSync(path, { force: true }); } catch (e) { console.error(e); }
}

function removeLeftovers(dataDir: string): void {
  try {
    for (const name of readdirSync(dataDir)) {
      if (RESTORING.test(name) && lstatSync(join(dataDir, name), { throwIfNoEntry: false })?.isFile()) remove(join(dataDir, name));
    }
  } catch (e) { console.error(e); }
}

/** Refuses a file that is not VibMngr's data, or is newer than this VibMngr, and brings an older one up to date. */
function prepare(path: string): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path); // not openDb yet: that would fill an empty file with an empty VibMngr
    const checked = db.prepare('PRAGMA quick_check').all() as { quick_check: string }[];
    if (checked.length !== 1 || checked[0]!.quick_check !== 'ok' || userVersion(db) === 0) throw refusal(409, 'copy_back_damaged');
    db.close();
    db = undefined;
    openDb(path).close();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if (e instanceof NewerDataError) throw refusal(409, 'copy_back_newer');
    // SQLite's "error", "damaged", "constraint" and "not a database" speak of the file; a full disk and the like do not.
    if (![1, 11, 19, 26].includes(((e as { errcode?: number }).errcode ?? 0) & 0xff)) throw e;
    console.error(e);
    throw refusal(409, 'copy_back_damaged');
  } finally {
    db?.close();
  }
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Gives every table the rows it has in the attached copy, in the same order, except those in AS_NOW and BOTH. Call inside
 * a transaction with foreign keys off.
 */
function replaceRows(db: DatabaseSync): void {
  const marker = readSampleMarker(db);
  const machinesNow = JSON.stringify((db.prepare('SELECT id FROM machines').all() as { id: string }[]).map((m) => m.id));

  // A sample machine or provider of now that the copy does not have goes, with what only speaks of it.
  for (const [table, listed, column] of [['machines', marker?.machines, 'machine_id'], ['providers', marker?.providers, 'provider_id']] as const) {
    const gone = db.prepare(`DELETE FROM main.${table} WHERE (id LIKE 'sample-%' OR id IN (SELECT value FROM json_each(?)))
      AND id NOT IN (SELECT id FROM restoring.${table}) RETURNING id`).all(JSON.stringify(listed ?? [])) as { id: string }[];
    for (const { id } of gone) {
      db.prepare(`DELETE FROM machine_providers WHERE ${column}=?`).run(id);
      db.prepare("DELETE FROM settings WHERE instr(':' || key || ':', ':' || ? || ':') > 0").run(id);
    }
  }
  // What is sample data goes with the rows it speaks of, so it is the copy's.
  db.prepare("DELETE FROM settings WHERE key='sample_data'").run();

  // Read from the data itself, so that a table added later comes along.
  const tables = db.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as { name: string }[];
  for (const { name } of tables) {
    if (AS_NOW.has(name)) continue;
    const columns = db.prepare('SELECT name, pk FROM pragma_table_info(?)').all(name) as { name: string; pk: number }[];
    const list = columns.map((c) => quote(c.name)).join(', ');
    const { wr } = db.prepare("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?").get(name) as { wr: number };
    const table = quote(name);
    let where = '';
    if (BOTH.has(name)) {
      const same = columns.filter((c) => c.pk).map((c) => `m.${quote(c.name)} = c.${quote(c.name)}`).join(' AND ');
      where = ` WHERE NOT EXISTS (SELECT 1 FROM main.${table} m WHERE ${same})`;
      // A join code of the copy may have been used since: it must not work again.
      if (name === 'settings') where += " AND c.key NOT LIKE 'join-code:%'";
    } else {
      db.exec(`DELETE FROM main.${table}`);
    }
    db.exec(`INSERT INTO main.${table} (${list}) SELECT ${list} FROM restoring.${table} c${where}${wr ? '' : ' ORDER BY c.rowid'}`);
  }

  db.prepare("UPDATE machines SET state='offline' WHERE id NOT IN (SELECT value FROM json_each(?))").run(machinesNow);
  db.exec('DELETE FROM api_tokens WHERE machine_id IS NOT NULL AND machine_id NOT IN (SELECT id FROM machines)');
  db.exec('DELETE FROM limit_samples WHERE provider_id NOT IN (SELECT id FROM providers)');
}

/**
 * Stops the loops of the real projects and marks their unfinished jobs, waiting ones too, to be ended as lost: lease_until
 * 0 is what expireLeases ends, also after a crash before it has. Returns how many loops it stopped. Call inside the
 * transaction that replaced the rows.
 */
function stopWork(db: DatabaseSync): number {
  const sample = JSON.stringify(readSampleMarker(db)?.projects ?? []);
  const why = words('loop_stopped_copy');
  const stopped = db.prepare(`UPDATE loops SET state='stopped', state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template'
    WHERE state IN ('running','stopping') AND project_id NOT IN (SELECT value FROM json_each(?))`).run(why.code, why.tech, why.plain, sample);
  db.prepare("UPDATE jobs SET state='leased', lease_until=0 WHERE state IN ('queued','leased') AND project_id NOT IN (SELECT value FROM json_each(?))").run(sample);
  // A lost review is queued again and would be merged from the old state. As a lost build, the task starts over instead.
  db.exec(`UPDATE tasks SET stage='building' WHERE stage='review' AND id IN (SELECT j.task_id FROM jobs j JOIN attempts a ON a.id = j.attempt_id
    WHERE j.state='leased' AND j.lease_until=0 AND a.ended_at IS NULL)`);
  return Number(stopped.changes);
}

/** What the history line names: the two copies' file names, and when the one put back was made ('14 Sep 23:40', with the year after the month when it is another one). */
type RestoreNames = { copy: string; kept: string; made: string };

/**
 * Says in the history of each real project that a copy was put back: the history is the copy's now, so nothing else there
 * would explain why newer tasks are gone. Call inside the transaction that replaced the rows.
 */
function recordRestore(db: DatabaseSync, at: number, names: RestoreNames): void {
  const sample = JSON.stringify(readSampleMarker(db)?.projects ?? []);
  const projects = db.prepare('SELECT id FROM projects WHERE id NOT IN (SELECT value FROM json_each(?))').all(sample) as { id: string }[];
  const text = words('history_copy_back', names);
  for (const { id } of projects) systemEvent(db, { at, projectId: id, taskId: null, kind: 'loop', text, data: {} });
}

/** Ends the jobs stopWork marked, the usual way: the sweep knows them by their lease_until 0 and says a copy was put back. */
function endJobs(ctx: EngineContext): void {
  expireLeases({ ...ctx, publish: () => {} });
}

/**
 * The live sample machine's key is an access token, so those of now count: a machine that came with the copy has none. Its
 * old key file then goes, so that the live sample is set up again instead of standing still with a key that is refused.
 */
function dropDeadSampleKey({ db, dataDir }: EngineContext): void {
  const marker: (SampleMarker & { liveMachine?: string; liveFolder?: string }) | null = readSampleMarker(db);
  if (!marker?.liveMachine || !marker.liveFolder || db.prepare('SELECT 1 FROM api_tokens WHERE machine_id=?').get(marker.liveMachine)) return;
  remove(join(dataDir, LIVE_FOLDER, marker.liveFolder, 'home', 'token'));
}

/** Attaches the prepared file and takes its rows, all or nothing. Returns how many loops were stopped. */
function takeRows(db: DatabaseSync, path: string, at: number, names: RestoreNames): number {
  // Has no effect inside a transaction, so before it: rows are replaced table by table, and checked at the end.
  db.exec('PRAGMA foreign_keys = OFF');
  let attached = false;
  try {
    db.prepare('ATTACH DATABASE ? AS restoring').run(path);
    attached = true;
    return transaction(db, () => {
      replaceRows(db);
      const stopped = stopWork(db);
      recordRestore(db, at, names);
      const broken = db.prepare('PRAGMA main.foreign_key_check').all() as { table: string }[];
      if (broken.length) throw new Error(`the copy's rows break a foreign key in ${[...new Set(broken.map((b) => b.table))].join(', ')}`);
      return stopped;
    });
  } finally {
    if (attached) try { db.exec('DETACH DATABASE restoring'); } catch (e) { console.error(e); }
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * Puts the safety copy `file` (its path; the caller has checked the name) back. Synchronous, so nothing else happens in
 * the middle, and not to be called inside a transaction. The copy itself is never opened or changed. Refuses, having
 * changed nothing, with one of COPY_BACK_REFUSAL_CODES; a safety copy of the present data that cannot be made is
 * 'copy_back_not_kept'.
 */
export function putCopyBack(ctx: EngineContext, file: string): CopyBack {
  const { db, dataDir } = ctx;
  removeLeftovers(dataDir);
  const sample = sampleMachines(db);
  const leased = db.prepare("SELECT machine_id FROM jobs WHERE state='leased'").all() as { machine_id: string | null }[];
  if (leased.some((j) => j.machine_id === null || !sample(j.machine_id))) throw refusal(409, 'copy_back_working');

  const restoring = join(dataDir, `.restoring-${randomUUID()}.db`);
  let mine = true;
  let kept: string;
  let stopped: number;
  try {
    // Before anything is copied or replaced. Rounded, and from the file, as the time on the copy's row under Account is.
    const at = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (at === undefined) throw refusal(404, 'copy_back_gone');
    const made = `${dayMonthYear(Math.round(at), ctx.now())} ${timeOfDay(Math.round(at))}`;
    try { copyFileSync(file, restoring, constants.COPYFILE_EXCL); } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      // A file already there is not ours to remove; a half-written one is.
      if (code === 'EEXIST') mine = false;
      if (code === 'ENOENT') throw refusal(404, 'copy_back_gone');
      throw e;
    }
    prepare(restoring);
    try { kept = basename(safetyCopy(db, dataDir, 'restore')); } catch (e) {
      // Its own sentence speaks only of a copy; the owner also has to hear that nothing was put back.
      if (e instanceof HttpError) throw refusal(500, 'copy_back_not_kept');
      throw e;
    }
    const live = stopLiveSample(db);
    try {
      stopped = takeRows(db, restoring, ctx.now(), { copy: basename(file), kept, made });
      dropDeadSampleKey(ctx);
    } finally {
      live.resume();
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    console.error(e);
    throw refusal(500, 'copy_back_failed');
  } finally {
    if (mine) for (const suffix of ['', '-journal', '-wal', '-shm']) remove(`${restoring}${suffix}`);
  }

  // The copy is back from here on, so a failure is not the restore's: the sweep ends these jobs on its next turn.
  try { endJobs(ctx); } catch (e) { console.error(e); }
  // The one just kept and the one put back stay whatever their age, so that Undo always finds its file.
  removeOldRestoreCopies(dataDir, [kept, basename(file)]);
  for (const topic of Object.keys(TOPICS) as StreamMessage['topic'][]) ctx.publish({ topic });
  return { kept, stopped, note: words('copy_back_done', { stopped }) };
}
