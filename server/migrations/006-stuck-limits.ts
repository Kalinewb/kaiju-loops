import type { DatabaseSync } from 'node:sqlite';

// Schema version 6: each loop keeps its own stuck limits (shared/stuck.ts, "the limits are the owner's to change").
// `loops.stuck_failures` is how many counted attempts in a row must end the same way before a task is stuck, and
// `loops.stuck_hours` is how many hours in one working stage make a task stuck. Both are nullable, with no default and no
// CHECK: NULL means the default limit, and `readStuckLimits` in shared/stuck.ts turns any stored value outside
// STUCK_LIMIT_RANGE into the default, so the allowed range can change later without a new migration.
//   ALTER TABLE loops ADD COLUMN stuck_failures INTEGER;
//   ALTER TABLE loops ADD COLUMN stuck_hours INTEGER;

export const SQL = `
ALTER TABLE loops ADD COLUMN stuck_failures INTEGER;
ALTER TABLE loops ADD COLUMN stuck_hours INTEGER;
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
