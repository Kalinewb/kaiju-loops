import type { DatabaseSync } from 'node:sqlite';

// Schema version 15: a loop that looks around only when the owner asks remembers the last ask. `loops.asked_at` is the time
// (milliseconds, the server's clock) of that ask; NULL means it was never asked. Who still has to look for it is read from
// the look jobs (server/engine/look-job.ts), so nothing else is stored.

export const SQL = 'ALTER TABLE loops ADD COLUMN asked_at INTEGER;';

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
