// Every start with new code leaves a whole copy of the data, logins included, so old ones are cleared away.
import { closeSync, lstatSync, openSync, readdirSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { UPDATE_COPIES } from './db.ts';

const KEEP = 10;
/** The names keepCopyBeforeUpdate in server/db.ts gives a whole copy: its time, and a counter if taken. */
const WHOLE = /^vibmngr-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?\.db$/;
const SQLITE = Buffer.from('SQLite format 3\0');

/**
 * The schema version in a database file's header, or undefined if it is not a database. The file is read as bytes:
 * opening it as a database could leave another file beside it.
 */
function schemaVersion(path: string): number | undefined {
  const header = Buffer.alloc(64);
  const fd = openSync(path, 'r');
  try {
    if (readSync(fd, header, 0, header.length, 0) < header.length) return undefined;
  } finally {
    closeSync(fd);
  }
  return header.subarray(0, SQLITE.length).equals(SQLITE) ? header.readUInt32BE(60) : undefined;
}

/**
 * Removes old whole copies from before an update. The 10 newest stay, and so does the newest copy of each schema
 * version, however old: it may be the only one from before a schema change. What is not surely a copy stays.
 * Never throws: what cannot be read or removed is logged.
 */
export function removeOldUpdateCopies(dataDir: string): void {
  const dir = join(dataDir, UPDATE_COPIES);
  let names: string[];
  try { names = readdirSync(dir); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(e);
    return;
  }
  const copies: { path: string; time: string; counter: number; version: number }[] = [];
  for (const name of names) {
    const match = WHOLE.exec(name);
    if (!match) continue;
    try {
      const path = join(dir, name);
      // lstat, so that a link is never taken for a file.
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
      const version = schemaVersion(path);
      // A name without a counter was taken first. Counters start at 2.
      if (version !== undefined) copies.push({ path, time: match[1]!, counter: Number(match[2] ?? 1), version });
    } catch (e) { console.error(e); }
  }
  copies.sort((a, b) => b.time.localeCompare(a.time) || b.counter - a.counter); // newest first
  const versions = new Set<number>();
  copies.forEach(({ path, version }, i) => {
    const newestOfVersion = !versions.has(version);
    versions.add(version);
    if (i < KEEP || newestOfVersion) return;
    try { rmSync(path, { force: true }); } catch (e) { console.error(e); }
  });
}
