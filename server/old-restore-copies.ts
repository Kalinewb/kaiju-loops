// Every copy put back, and every Undo of one, leaves a whole copy of the data, logins included, so old ones are cleared
// away. A copy the owner asked for is theirs and stays.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { COPY_FOLDER, listSafetyCopies } from './backup.ts';
import type { ManualCopy } from './backup.ts';

const KEEP = 10;

/**
 * Removes the copies kept before one was put back, except the 10 newest and those named in `keepAlso` (a computer's clock
 * that was set back would make the copy just made count as old). Only what listSafetyCopies lists can go.
 * Never throws: what cannot be read or removed is logged.
 */
export function removeOldRestoreCopies(dataDir: string, keepAlso: readonly string[]): void {
  let copies: ManualCopy[];
  try { copies = listSafetyCopies(dataDir); } catch (e) {
    console.error(e);
    return;
  }
  for (const { name } of copies.filter((c) => c.why === 'restore').slice(KEEP)) {
    if (keepAlso.includes(name)) continue;
    try { rmSync(join(dataDir, COPY_FOLDER, name), { force: true }); } catch (e) { console.error(e); }
  }
}
