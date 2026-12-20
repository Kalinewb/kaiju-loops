// Safety copies of the data on request ("Make a copy now"), and the list of them. The database holds logins and
// access-token hashes, so a copy is kept in the data folder and is never sent to anyone.
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './http/errors.ts';

export const COPY_FOLDER = 'manual-copies';

export const DATABASE_NOT_COPIED = 'VibMngr could not make a safety copy of its data. Ask whoever set up VibMngr to check the free disk space on the server, then try again.';

const COPY_NAME = /^vibmngr-[0-9TZ-]+(-\d+)?\.db$/;
// lstat, so that a link counts as taken even when it points nowhere.
const taken = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

export interface ManualCopy { name: string; bytes: number; made: number }

/**
 * Writes `manual-copies/vibmngr-<time>.db` and returns its path. Never overwrites: a taken name gets a counter.
 * The copy only gets its final name once it is whole, so a file with that name is always complete.
 */
export function safetyCopy(db: DatabaseSync, dataDir: string): string {
  const dir = join(dataDir, COPY_FOLDER);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let name = join(dir, `vibmngr-${stamp}.db`);
  let building = `${name}.incomplete`;
  try {
    mkdirSync(dir, { recursive: true });
    for (let i = 2; taken(name) || taken(building); i++) { name = join(dir, `vibmngr-${stamp}-${i}.db`); building = `${name}.incomplete`; }
    db.prepare('VACUUM INTO ?').run(building);
    renameSync(building, name);
    return name;
  } catch (e) {
    console.error(e);
    // Only this attempt's unfinished file; earlier copies are never touched.
    try { rmSync(building, { force: true }); } catch (left) { console.error(left); }
    throw new HttpError(500, DATABASE_NOT_COPIED);
  }
}

/** The copies made on request, newest first. */
export function listSafetyCopies(dataDir: string): ManualCopy[] {
  const dir = join(dataDir, COPY_FOLDER);
  let names: string[];
  try { names = readdirSync(dir); } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return [];
    throw e;
  }
  return names.flatMap((name) => {
    const file = COPY_NAME.test(name) ? lstatSync(join(dir, name), { throwIfNoEntry: false }) : undefined;
    return file?.isFile() ? [{ name, bytes: file.size, made: Math.round(file.mtimeMs) }] : [];
  }).sort((a, b) => b.made - a.made || b.name.localeCompare(a.name, undefined, { numeric: true }));
}
