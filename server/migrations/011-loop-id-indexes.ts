import type { DatabaseSync } from 'node:sqlite';

// Schema version 11: `people.loop_id` and `attempts.loop_id` (010-loop-identity.ts) get an index each. Without one,
// removing a loop (the ON DELETE SET NULL has to find its rows) and every lookup by loop read the whole table.
export const SQL = `
CREATE INDEX idx_people_loop ON people(loop_id);
CREATE INDEX idx_attempts_loop ON attempts(loop_id);
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
