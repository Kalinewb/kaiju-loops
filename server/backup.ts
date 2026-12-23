// Safety copies of the data on request ("Make a copy now"), and the list of them. The database holds logins and
// access-token hashes, so a copy is kept in the data folder and is never sent to anyone.
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { refusal } from './http/refusal.ts';

export const COPY_FOLDER = 'manual-copies';

/** Ends the name of a copy made just before another one was put back; a counter, if needed, comes after it. */
const BEFORE_RESTORE = '-before-restore';
const COPY_NAME = new RegExp(`^vibmngr-([0-9TZ-]+|\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z${BEFORE_RESTORE}(-\\d+)?)\\.db$`);
// lstat, so that a link counts as taken even when it points nowhere.
const taken = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Why a copy was made: the owner asked for it, or it keeps the data as it was before a copy was put back. */
export type CopyReason = 'asked' | 'restore';
export interface ManualCopy { name: string; bytes: number; made: number; why: CopyReason }

/**
 * Writes `manual-copies/vibmngr-<time>.db` and returns its path. Never overwrites: a taken name gets a counter.
 * With the reason 'restore' the name is `vibmngr-<time>-before-restore.db`, so that the list can tell it apart.
 * The copy only gets its final name once it is whole, so a file with that name is always complete.
 */
export function safetyCopy(db: DatabaseSync, dataDir: string, reason?: 'restore'): string {
  const dir = join(dataDir, COPY_FOLDER);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `vibmngr-${stamp}${reason === 'restore' ? BEFORE_RESTORE : ''}`;
  let name = join(dir, `${base}.db`);
  let building = `${name}.incomplete`;
  try {
    mkdirSync(dir, { recursive: true });
    for (let i = 2; taken(name) || taken(building); i++) { name = join(dir, `${base}-${i}.db`); building = `${name}.incomplete`; }
    db.prepare('VACUUM INTO ?').run(building);
    renameSync(building, name);
    return name;
  } catch (e) {
    console.error(e);
    // Only this attempt's unfinished file; earlier copies are never touched.
    for (const left of [building, `${building}-journal`]) {
      try { rmSync(left, { force: true }); } catch (stuck) { console.error(stuck); }
    }
    throw refusal(500, 'backup_not_copied');
  }
}

/** The copies made on request and those kept before one was put back, newest first. */
export function listSafetyCopies(dataDir: string): ManualCopy[] {
  const dir = join(dataDir, COPY_FOLDER);
  let names: string[];
  try { names = readdirSync(dir); } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return [];
    throw e;
  }
  return names.flatMap((name) => {
    const file = COPY_NAME.test(name) ? lstatSync(join(dir, name), { throwIfNoEntry: false }) : undefined;
    const why: CopyReason = name.includes(BEFORE_RESTORE) ? 'restore' : 'asked';
    return file?.isFile() ? [{ name, bytes: file.size, made: Math.round(file.mtimeMs), why }] : [];
  }).sort((a, b) => b.made - a.made || b.name.localeCompare(a.name, undefined, { numeric: true }));
}
