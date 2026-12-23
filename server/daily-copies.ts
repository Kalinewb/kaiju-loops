// Daily safety copies, always on: a copy of the database from each of the last 7 days, in `daily-copies/` inside
// the data folder. A copy holds logins, so it is never served to anyone. Only files this module names itself are
// ever listed, read or deleted.
import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../shared/api.ts';
import { words } from '../shared/words.ts';
import { openDb } from './db.ts';

const COPY_NAME = /^vibmngr-\d{4}-\d{2}-\d{2}(-\d+)?\.db$/;
/** A copy opened for reading, left behind when VibMngr stopped in the middle. */
const READING_NAME = /^\.reading-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db(-journal)?$/;
/** A new copy once the last one is this old: under a day, so that the hourly check does not drift later every day. */
const AGE_FOR_NEXT = 20 * 60 * 60_000;

export interface DailyCopy { name: string; day: string; bytes: number; made: string }
/** Why there is no copy of today, in both wordings. */
export type CopyFailure = Words & { code: string };
export interface DailyCopies {
  dir: string;
  /** Makes a copy if one is due. Never rejects: a failure is told by lastError() and lastFailure(). */
  run(): Promise<void>;
  /** Newest first. */
  list(): DailyCopy[];
  /** The plain wording of lastFailure(). */
  lastError(): string | null;
  lastFailure(): CopyFailure | null;
  /**
   * Opens a copy for reading and gives it to `read`; undefined when `name` is not one list() gives. The copy itself is
   * never opened: a reading file made from it is, then closed and removed, also when `read` throws.
   */
  read<T>(name: string, read: (db: DatabaseSync) => T): T | undefined;
}

// lstat, so that a link is never taken for a file, and counts as a taken name even when it points nowhere.
const found = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** `changed` is called after a run that made a copy, or that found the failure new, different or gone. */
export function dailyCopies({ db, dataDir, now = Date.now, keep = 7, changed }: { db: DatabaseSync; dataDir: string; now?: () => number; keep?: number; changed?: () => void }): DailyCopies {
  const dir = join(dataDir, 'daily-copies');
  let running = false;
  let started = false;
  // Kept apart: reading the folder again ends a read error, and only a new copy ends a failed one.
  let readError: CopyFailure | null = null;
  let copyError: CopyFailure | null = null;
  /** The failure as `changed` last heard of it. Reading the list can change it between runs, so it is not taken at a run's start. */
  let told = 'null';
  let made = false;

  const failure = (code: string, e: unknown): CopyFailure => words(code, { detail: e instanceof Error ? e.message : String(e) });
  const lastFailure = () => copyError ?? readError;

  function tell() {
    const key = JSON.stringify(lastFailure());
    const news = made || key !== told;
    made = false;
    told = key;
    if (!news) return;
    // Whoever listens must not be able to stop the copies.
    try { changed?.(); } catch (e) { console.error(e); }
  }

  function names(): string[] {
    try {
      const all = readdirSync(dir);
      readError = null;
      return all;
    } catch (e) {
      // Not there yet, or something else is in its place: there are no copies to show.
      if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) {
        readError = null;
        return [];
      }
      // Anything else (say, the folder may not be read) is reported through lastFailure(), not thrown at the reader.
      console.error(e);
      readError = failure('backup_daily_unreadable', e);
      return [];
    }
  }

  function list(): DailyCopy[] {
    return names().flatMap((name) => {
      if (!COPY_NAME.test(name)) return [];
      const file = found(join(dir, name));
      return file?.isFile() ? [{ name, day: name.match(/\d{4}-\d{2}-\d{2}/)![0], bytes: file.size, made: file.mtime.toISOString() }] : [];
    }).sort((a, b) => b.made.localeCompare(a.made) || b.name.localeCompare(a.name, undefined, { numeric: true }));
  }

  /** Removes a file if it can; what cannot be removed is only logged. */
  function remove(path: string) {
    try { rmSync(path, { force: true }); } catch (e) { console.error(e); }
  }

  function removeLeftReadingFiles() {
    try {
      for (const name of names()) if (READING_NAME.test(name) && found(join(dir, name))?.isFile()) remove(join(dir, name));
    } catch (e) { console.error(e); }
  }

  /** The local calendar day, with -2, -3 and so on when that name is taken, so nothing is ever overwritten. */
  function freeName(): string {
    const d = new Date(now());
    const base = `vibmngr-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    let name = `${base}.db`;
    for (let i = 2; found(join(dir, name)) || found(join(dir, `${name}.incomplete`)); i++) name = `${base}-${i}.db`;
    return name;
  }

  function copyIfDue() {
    let partial: string | undefined;
    try {
      mkdirSync(dir, { recursive: true });
      // Judged by when the files were written, never by their names. A time in the future (the server's clock went back)
      // does not count as recent, so a changed clock cannot stop the copies.
      const copies = list();
      // Unseen copies are not missing ones: without the list, a copy could be made every hour and none ever removed.
      if (readError) return;
      if (copies.some((c) => { const age = now() - Date.parse(c.made); return age >= 0 && age < AGE_FOR_NEXT; })) return;
      const name = freeName();
      partial = join(dir, `${name}.incomplete`);
      db.prepare('VACUUM INTO ?').run(partial);
      renameSync(partial, join(dir, name));
      partial = undefined;
      copyError = null;
      made = true;
      // Only now that the new copy is complete. It is never among those removed, whatever the other files' times say.
      for (const old of list().filter((c) => c.name !== name).slice(keep - 1)) remove(join(dir, old.name));
    } catch (e) {
      console.error(e);
      // Only what this attempt made; it also gives its disk space back.
      if (partial) { remove(partial); remove(`${partial}-journal`); }
      copyError = failure('backup_daily_failed', e);
    }
  }

  async function run() {
    if (!started) { started = true; removeLeftReadingFiles(); }
    if (running) return;
    running = true;
    try {
      // Lets whatever started this be answered first.
      await new Promise<void>((done) => setImmediate(done));
      copyIfDue();
    } catch (e) {
      console.error(e);
      copyError = failure('backup_daily_failed', e);
    } finally {
      running = false;
      tell();
    }
  }

  function read<T>(name: string, use: (db: DatabaseSync) => T): T | undefined {
    // Only a name list() gives, compared whole, so no path is ever built from what a request says.
    if (!list().some((c) => c.name === name)) return undefined;
    // openDb brings an older schema up to date, which writes, so it opens a copy of the copy. EXCL: never one that is there.
    const reading = join(dir, `.reading-${randomUUID()}.db`);
    let db: DatabaseSync | undefined;
    let mine = true;
    try {
      try { copyFileSync(join(dir, name), reading, constants.COPYFILE_EXCL); } catch (e) {
        // A file already there is not ours to remove; a half-written one is.
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') mine = false;
        throw e;
      }
      db = openDb(reading);
      return use(db);
    } finally {
      try { db?.close(); } catch (e) { console.error(e); }
      if (mine) { remove(reading); remove(`${reading}-journal`); }
    }
  }

  return { dir, run, list, lastError: () => lastFailure()?.plain ?? null, lastFailure, read };
}
