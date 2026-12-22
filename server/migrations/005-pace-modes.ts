import type { DatabaseSync } from 'node:sqlite';

// Schema version 5: a loop's goal can also be one of the four pace modes (docs/PRODUCT.md, pacing). The goal list was
// ('fast','steady'); it becomes ('fast','steady','five_hour','week','half','full'). The codes are written out here as
// literals and are not imported from shared/pace-modes.ts: a migration must never change after release, and that file
// may.
// The goal check is written into the text of the `loops` table, and SQLite cannot change a check in place, so the table
// is rebuilt the way version 3 rebuilt `jobs`: same columns, defaults, checks and foreign keys as version 1 made them,
// except for the longer goal list. The default stays 'steady'.
//
// What was found: `pragma_foreign_key_list` over every table of schema 4 shows that NO table references `loops`, and
// `sqlite_master` holds no index and no trigger on it except the automatic one for its primary key, which the new table
// makes again by itself. So there is nothing to recreate besides the table, and no other table needs a rebuild.
//
// Why a rebuild with `PRAGMA defer_foreign_keys` and not `PRAGMA writable_schema`: the rebuild uses only ordinary
// statements, so a mistake fails the migration (it runs in one transaction and rolls back whole) instead of leaving a
// schema that looks right and is not.
//   1. `defer_foreign_keys = ON`: `loops.project_id` is a cascading reference to `projects`, and `preset_id` points at
//      `presets`; breaks are counted and only judged when the transaction ends, and the setting switches itself off then.
//   2. The rows are parked in a scratch table that has no references, `loops` is dropped and made again under its own
//      name (a scratch name plus a rename would leave a different table text).
//   3. Every row goes back with all its values, and the scratch table is dropped. Had a row been lost or its reference
//      broken, the commit would be refused and nothing would change.

const COLUMNS = 'project_id, state, preset_id, goal, finish_by, week_share, engineers_max, batch_merges, batch_age_s, max_attempts, '
  + 'state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by';

export const SQL = `
PRAGMA defer_foreign_keys = ON;
CREATE TABLE loops_keep AS SELECT ${COLUMNS} FROM loops;
DROP TABLE loops;
CREATE TABLE loops (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'setting_up' CHECK (state IN ('running','stopping','stopped','setting_up')),
  preset_id TEXT REFERENCES presets(id),
  goal TEXT NOT NULL DEFAULT 'steady' CHECK (goal IN ('fast','steady','five_hour','week','half','full')),
  finish_by INTEGER,
  week_share INTEGER NOT NULL DEFAULT 50 CHECK (week_share BETWEEN 0 AND 100),
  engineers_max INTEGER NOT NULL DEFAULT 2 CHECK (engineers_max >= 0),
  batch_merges INTEGER NOT NULL DEFAULT 5 CHECK (batch_merges >= 1),
  batch_age_s INTEGER NOT NULL DEFAULT 21600 CHECK (batch_age_s >= 1),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  state_reason_code TEXT,
  state_reason_tech TEXT,
  state_reason_plain TEXT,
  state_reason_plain_by TEXT CHECK (state_reason_plain_by IS NULL OR state_reason_plain_by IN ('template','model','fallback'))
);
INSERT INTO loops (${COLUMNS}) SELECT ${COLUMNS} FROM loops_keep;
DROP TABLE loops_keep;
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
