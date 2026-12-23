// A stop while a safety copy is being written leaves its unfinished file, and perhaps that file's journal, behind.
// They hold logins and can be as large as the database, and nothing lists them, so they are removed here.
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { COPY_FOLDER } from './backup.ts';

// Only the unfinished names server/daily-copies.ts and server/backup.ts make, matched whole. pre-update-copies/ is
// not here: another program can be writing there.
const LEFTOVERS: [folder: string, name: RegExp][] = [
  ['daily-copies', /^vibmngr-\d{4}-\d{2}-\d{2}(-\d+)?\.db\.incomplete(-journal)?$/],
  [COPY_FOLDER, /^vibmngr-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-\d+)?\.db\.incomplete(-journal)?$/],
];
/** A file written this recently may belong to a copy that is being made right now. */
const OLD_ENOUGH = 60 * 60_000;

/** Removes the old unfinished copies in the data folder. Never throws: what cannot be read or removed is logged. */
export function removeLeftoverCopies(dataDir: string, now: number): void {
  for (const [folder, leftover] of LEFTOVERS) {
    const dir = join(dataDir, folder);
    let names: string[];
    try { names = readdirSync(dir); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(e);
      continue;
    }
    for (const name of names) {
      if (!leftover.test(name)) continue;
      try {
        const path = join(dir, name);
        // lstat, so that a link is never taken for a file.
        const file = lstatSync(path, { throwIfNoEntry: false });
        if (file?.isFile() && now - file.mtimeMs > OLD_ENOUGH) rmSync(path, { force: true });
      } catch (e) { console.error(e); }
    }
  }
}
