import type { DatabaseSync } from 'node:sqlite';

// Schema version 8: a loop remembers when it was started. `loops.started_at` is the time (milliseconds, the server's
// clock) at which the owner's Start last moved the loop to 'running'. The ramp rule for adding engineers gradually
// needs it. It is nullable, with no default and no CHECK: NULL means the loop was started before
// schema 8, or never. Stop does not clear it, and starting a loop that is already running leaves it alone.
//   ALTER TABLE loops ADD COLUMN started_at INTEGER;

export const SQL = 'ALTER TABLE loops ADD COLUMN started_at INTEGER;';

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
