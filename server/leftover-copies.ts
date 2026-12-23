// A stop while a safety copy is being written leaves its unfinished file, and perhaps that file's journal, behind.
// They hold logins and can be as large as the database, and nothing lists them, so they are removed here.
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { COPY_FOLDER } from './backup.ts';
import { UPDATE_COPIES } from './db.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** The names server/backup.ts and server/db.ts give a copy that is not whole yet: its time, and a counter if taken. */
const TIMED = /^vibmngr-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-\d+)?\.db\.incomplete(-journal)?$/;
/** The same for the copy folder, where a copy kept before one is put back has that in its name. */
const ON_REQUEST = /^vibmngr-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-before-restore)?(-\d+)?\.db\.incomplete(-journal)?$/;

// Only the unfinished names VibMngr makes, matched whole. A file written less than `oldEnough` ago may belong to a
// copy that is being made right now. The folder for copies before an update has a day, not an hour: another program,
// such as the password command, can be writing there, and this one cannot ask it.
const LEFTOVERS: [folder: string, name: RegExp, oldEnough: number][] = [
  [UPDATE_COPIES, TIMED, DAY],
  ['daily-copies', /^vibmngr-\d{4}-\d{2}-\d{2}(-\d+)?\.db\.incomplete(-journal)?$/, HOUR],
  [COPY_FOLDER, ON_REQUEST, HOUR],
];

/** Removes the old unfinished copies in the data folder. Never throws: what cannot be read or removed is logged. */
export function removeLeftoverCopies(dataDir: string, now: number): void {
  for (const [folder, leftover, oldEnough] of LEFTOVERS) {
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
        if (file?.isFile() && now - file.mtimeMs > oldEnough) rmSync(path, { force: true });
      } catch (e) { console.error(e); }
    }
  }
}
