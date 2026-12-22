import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LATEST_VERSION, MIGRATIONS } from './migrations/index.ts';

/** The folder that holds server/ and shared/. */
const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** In the data folder: the copies kept before a newer VibMngr first opens older data. */
export const UPDATE_COPIES = 'pre-update-copies';
/** In the data folder: the fingerprint of the code that last had a copy made for it, or that created the data. */
const FINGERPRINT = 'code-fingerprint';

/** How long a write waits for another program that has the data, before it gives up. */
export const BUSY_MS = 5000;
/** For someone whose save or start was refused because another program had the data too long. */
export const BUSY_WORDS = 'VibMngr is busy saving. Wait a moment and try again. If it keeps happening, close any other program that is using your data (such as a password command or a copy of the data folder).';

/** True for SQLite's "busy" (5) and "locked" (6): another program had the data for longer than we waited. */
export function isBusy(e: unknown): boolean {
  const code = (e as { errcode?: number } | null)?.errcode;
  return typeof code === 'number' && [5, 6].includes(code & 0xff);
}

/** Changes whenever the code that reads the data does. A ZIP download has no git, and the version number stays. */
export function codeFingerprint(root: string = APP_ROOT): string {
  const hash = createHash('sha256');
  const add = (folder: string) => {
    const path = join(root, folder);
    if (!existsSync(path)) return;
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = `${folder}/${entry.name}`;
      if (entry.isDirectory()) add(name);
      else if (entry.isFile()) {
        const content = readFileSync(join(root, name));
        hash.update(`${name}\0${content.length}\0`).update(content);
      }
    }
  };
  add('server');
  add('shared');
  return hash.digest('hex');
}

export function saveFingerprint(dataDir: string, fingerprint: string): void {
  // If it cannot be saved, the next start only makes one more copy.
  try { writeFileSync(join(dataDir, FINGERPRINT), `${fingerprint}\n`); } catch { /* nothing is lost */ }
}

function savedFingerprint(dataDir: string): string | undefined {
  try { return readFileSync(join(dataDir, FINGERPRINT), 'utf8').trim(); } catch { return undefined; }
}

/** The data was left as it was and not opened: it could not be read ('open'), or no copy could be made ('copy'). */
export class UpdateCopyError extends Error {
  readonly reason: 'open' | 'copy';
  readonly file: string;
  readonly folder: string;
  constructor(reason: 'open' | 'copy', file: string, folder: string, cause: unknown) {
    super(reason === 'open' ? `Could not open ${file}` : `Could not make a copy in ${folder}`, { cause });
    this.reason = reason; this.file = file; this.folder = folder;
  }
}

/** True when opening this data would change it: it was made by an earlier schema than this code's. */
function olderThanCode(db: DatabaseSync): boolean {
  return userVersion(db) < LATEST_VERSION;
}

export const copyMade = (copy: string) =>
  `VibMngr saved a safety copy of your data in ${copy} before opening it, so keep that file until you have seen that your projects are all there.`;

/**
 * Before code that has not seen this data opens it (and may change it), writes `pre-update-copies/vibmngr-<time>.db`
 * and returns its path. Never overwrites an earlier copy. Without the copy it throws UpdateCopyError, and the data
 * stays as it was. Returns undefined when no copy is needed: no data yet, or this code already had one made.
 */
export function keepCopyBeforeUpdate(dataDir: string, fingerprint: string = codeFingerprint()): string | undefined {
  const file = join(dataDir, 'vibmngr.db');
  const folder = join(dataDir, UPDATE_COPIES);
  if (!existsSync(file)) return undefined;
  const seen = savedFingerprint(dataDir) === fingerprint;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file); // not openDb, which changes older data
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    if (seen && !olderThanCode(db)) { db.close(); return undefined; }
  } catch (e) {
    db?.close();
    throw new UpdateCopyError('open', file, folder, e);
  }
  let partial: string | undefined;
  try {
    mkdirSync(folder, { recursive: true });
    const base = join(folder, `vibmngr-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    // lstat, so that a link counts as taken even when it points nowhere.
    const taken = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    let copy = `${base}.db`;
    for (let i = 2; taken(copy) || taken(`${copy}.incomplete`); i++) copy = `${base}-${i}.db`;
    partial = `${copy}.incomplete`;
    db.prepare('VACUUM INTO ?').run(partial);
    renameSync(partial, copy);
    saveFingerprint(dataDir, fingerprint);
    return copy;
  } catch (e) {
    // Only what this attempt made; it also gives its disk space back.
    if (partial) for (const left of [partial, `${partial}-journal`]) try { rmSync(left, { force: true }); } catch { /* the error below still helps */ }
    // 11 and 26 are SQLite's "damaged" and "not a database".
    throw new UpdateCopyError([11, 26].includes(((e as { errcode?: number }).errcode ?? 0) & 0xff) ? 'open' : 'copy', file, folder, e);
  } finally {
    db.close();
  }
}

/**
 * Opens the data in `dataDir` the way every start does (the server, set-password, Docker): first keeps a copy if
 * this code has not seen the data, then brings it up to date. Data this code creates needs no copy later.
 * The notice goes to the error output, which logs keep, so a command's own output stays as it was.
 */
export function openData(dataDir: string, say: (text: string) => void = console.error,fingerprint: string = codeFingerprint()): DatabaseSync {
  const file = join(dataDir, 'vibmngr.db');
  const isNew = !existsSync(file);
  const copy = keepCopyBeforeUpdate(dataDir, fingerprint);
  const db = openDb(file);
  if (copy) say(copyMade(copy)); // only once the data has opened: a start that stops as busy prints one message
  if (isNew) saveFingerprint(dataDir, fingerprint);
  return db;
}

/** What to tell someone whose data was not opened, and what to do next. `stopped` says what did not happen. */
export function updateCopyProblem(e: UpdateCopyError, stopped: string, again: string): string {
  return e.reason === 'open'
    ? `${stopped}: VibMngr could not open its data file ${e.file}. Nothing was changed. Do not delete that file. If it is damaged, put back your latest backup copy of it. Otherwise check that the disk is not full and that VibMngr may read and change ${dirname(e.file)}, then ${again}.`
    : `${stopped} and nothing was changed, because VibMngr could not make a safety copy of your data first: free up disk space, check that ${e.folder} is a folder (not a file) that VibMngr may change, then ${again}.`;
}

/** The first line of an error, for the person helping: never a stack trace. */
export const details = (e: unknown): string => {
  const { code, message } = (e ?? {}) as { code?: string; message?: string };
  const text = String(message ?? e).split('\n')[0];
  return `Details: ${code && !text.includes(code) ? `${code}: ` : ''}${text}`;
};

/** Why opening the data failed, when it is not about the safety copy. */
function openProblem(e: unknown, dataDir: string, stopped: string, again: string): string {
  if (isBusy(e)) return `${stopped}. ${BUSY_WORDS} Then ${again}.`;
  if (e instanceof NewerDataError) return `${stopped}. ${NEWER_DATA_WORDS}`;
  const { code, errcode } = (e ?? {}) as { code?: string; errcode?: number };
  const sqlite = (errcode ?? 0) & 0xff;
  // SQLite's "damaged" and "not a database".
  if (sqlite === 11 || sqlite === 26) return updateCopyProblem(new UpdateCopyError('open', join(dataDir, 'vibmngr.db'), '', e), stopped, again);
  // File system errors, and SQLite's "no permission", "read only", "disk error", "disk full" and "cannot open".
  if (['EACCES', 'EPERM', 'EEXIST', 'ENOTDIR', 'ENOENT', 'EROFS', 'ENOSPC', 'EIO'].includes(code ?? '') || [3, 8, 10, 13, 14].includes(sqlite))
    return `${stopped}: VibMngr could not use its data folder ${dataDir}. Check that the folder exists, is not a file and can be written to, and that the disk is not full, then ${again}.`;
  return `${stopped} because something unexpected went wrong. Try to ${again}; if it happens again, give the line below to whoever helps you.`;
}

/** For the server and its commands: opens the data, or says in plain words why not and ends the program. */
export function openDataOrStop(dataDir: string, stopped: string, again: string): DatabaseSync {
  try {
    return openData(dataDir);
  } catch (e) {
    const copy = e instanceof UpdateCopyError ? e : undefined;
    const cause = copy ? copy.cause : e;
    console.error(copy && !isBusy(cause) ? updateCopyProblem(copy, stopped, again) : openProblem(cause, dataDir, stopped, again));
    // Busy is understood and the sentence says it all.
    if (!isBusy(cause)) console.error(details(cause));
    process.exit(1);
  }
}


/** The schema version stored in the data (0 for a database nothing has been made in). */
export function userVersion(db: DatabaseSync): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

/** The data was made by a newer VibMngr than this one, and is left as it is. */
export class NewerDataError extends Error {
  readonly found: number;
  readonly known: number;
  constructor(found: number, known: number) {
    super(`The data has schema version ${found}, and this VibMngr only knows up to ${known}`);
    this.found = found; this.known = known;
  }
}
export const NEWER_DATA_WORDS = 'These data were saved by a newer VibMngr than the one you started, so nothing was opened or changed. Update VibMngr to the newest version, then start it again.';

/**
 * Brings the data up to `target` (the newest by default), one numbered migration at a time. Each runs in its own
 * transaction together with the new version number, so a failure leaves the data at the last complete version.
 */
export function migrate(db: DatabaseSync, target: number = LATEST_VERSION): void {
  const found = userVersion(db);
  if (found > LATEST_VERSION) throw new NewerDataError(found, LATEST_VERSION);
  for (const m of MIGRATIONS) {
    if (m.version <= found || m.version > target) continue;
    transaction(db, () => {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
    });
  }
}

/** Runs `work` as one all-or-nothing change, also when called inside another one (then the outer one decides). */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  if (db.isTransaction) return work();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* nothing left to undo */ }
    throw e;
  }
}

/** A hash of everything the schema is made of (tables, columns, keys, indexes, triggers), so a change to it is noticed. */
export function schemaHash(db: DatabaseSync): string {
  const hash = createHash('sha256');
  const objects = db.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string; tbl_name: string }[];
  for (const o of objects) {
    hash.update(`${o.type} ${o.name} on ${o.tbl_name}\n`);
    if (o.type === 'table') {
      for (const c of db.prepare('SELECT cid, name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)').all(o.name) as object[]) hash.update(`  col ${JSON.stringify(c)}\n`);
      for (const f of db.prepare('SELECT "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq').all(o.name) as object[]) hash.update(`  fk ${JSON.stringify(f)}\n`);
    }
    if (o.type === 'index') for (const c of db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(o.name) as { name: string | null }[]) hash.update(`  on ${c.name}\n`);
  }
  // The checks and defaults are part of the table's own text.
  for (const r of db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { sql: string }[]) hash.update(r.sql.replace(/\s+/g, ' '));
  // So are an index's UNIQUE, expressions and WHERE, and a trigger's body. SQLite's own indexes have no text.
  for (const r of db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type, name").all() as { sql: string }[]) hash.update(r.sql.replace(/\s+/g, ' '));
  return hash.digest('hex');
}

/** `busyMs` is how long to wait for another program that has the data (tests make it short). */
export function openDb(path: string, busyMs: number = BUSY_MS): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    // Before any other statement, so that none of them fails at once when the data is in use.
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`);
    // WAL: runners write while the live stream reads. Copies are made with VACUUM INTO, which is safe in WAL.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
  } catch (e) { db.close(); throw e; }
  return db;
}
