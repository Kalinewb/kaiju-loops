import type { DatabaseSync } from 'node:sqlite';

// Schema version 10: a project can have several loops (docs/PRODUCT.md, "Projects and loops"), so a loop gets an id of its
// own. Until now `loops.project_id` was the primary key. Behaviour does not change here: no route, engine or screen reads
// the new columns yet.
//
// The project's Build loop is the one whose `id` is the project's id (`loops.id = projects.id`). Every loop that exists is
// that loop, so the Undo lines already recorded for the table 'loops', whose row id is the project id, stay valid.
//
// New columns: `id`, `name` ('Build'), `job` ('build', 'maintain' or 'check'), `wakes` with `wakes_arg` (every value that
// `people.runs` allows, because a person's schedule is later copied into it), `reserve_pct` (the part of the usage line
// kept free for this loop, 0 to 50) and `sort`. `project_id` is no longer unique and gets an index. The values are written
// out as literals: a migration must never change after release.
//
// Code that inserts a loop with only `project_id` still means "the Build loop". SQLite, unlike most databases, allows NULL
// in a TEXT primary key, so such a row can be inserted and the trigger `loops_default_id` then sets `id` to `project_id`.
// A NULL never conflicts with anything, so the primary key alone would let a second Build row in: the unique index
// `idx_loops_identity` on `coalesce(id, project_id)` is judged at the insert itself, so a second such insert fails, or is
// ignored by INSERT OR IGNORE, as it was when `project_id` was the primary key.
//
// `people.loop_id` and `attempts.loop_id` name the loop of a person and of an attempt. Rows that exist are given their
// project's Build loop where there is one. A person or attempt with no `loop_id` counts as the Build loop's.
//
// The rebuild of `loops` follows version 5 (005-pace-modes.ts), whose header explains `PRAGMA defer_foreign_keys` and the
// scratch table. Nothing referred to `loops` before this version, and the two `loop_id` columns are added after it.
//
// WARNING for whoever rebuilds `loops` later: `people.loop_id` and `attempts.loop_id` are ON DELETE SET NULL, and dropping
// a table deletes its rows first, so DROP TABLE loops EMPTIES EVERY `loop_id`, also inside a transaction with deferred
// foreign keys. Park both columns aside with their row ids and write them back after the new table is filled. The trigger
// and the two indexes go with the dropped table too, so make them again.

const COLUMNS = 'project_id, state, preset_id, goal, finish_by, week_share, engineers_max, batch_merges, batch_age_s, max_attempts, '
  + 'state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by, stuck_failures, stuck_hours, started_at';

export const SQL = `
PRAGMA defer_foreign_keys = ON;
CREATE TABLE loops_keep AS SELECT ${COLUMNS} FROM loops;
DROP TABLE loops;
CREATE TABLE loops (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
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
  state_reason_plain_by TEXT CHECK (state_reason_plain_by IS NULL OR state_reason_plain_by IN ('template','model','fallback')),
  stuck_failures INTEGER,
  stuck_hours INTEGER,
  started_at INTEGER,
  name TEXT NOT NULL DEFAULT 'Build',
  job TEXT NOT NULL DEFAULT 'build' CHECK (job IN ('build','maintain','check')),
  wakes TEXT NOT NULL DEFAULT 'always' CHECK (wakes IN ('always','every_change','every_n_merges','daily','on_ask','queue_low','ideas_low','every_minutes')),
  wakes_arg INTEGER,
  reserve_pct INTEGER NOT NULL DEFAULT 0 CHECK (reserve_pct BETWEEN 0 AND 50),
  sort INTEGER NOT NULL DEFAULT 0
);
INSERT INTO loops (id, ${COLUMNS}) SELECT project_id, ${COLUMNS} FROM loops_keep;
DROP TABLE loops_keep;
CREATE INDEX idx_loops_project ON loops(project_id, sort);
CREATE UNIQUE INDEX idx_loops_identity ON loops(coalesce(id, project_id));
CREATE TRIGGER loops_default_id AFTER INSERT ON loops WHEN NEW.id IS NULL
BEGIN
  UPDATE loops SET id = NEW.project_id WHERE rowid = NEW.rowid;
END;

ALTER TABLE people ADD COLUMN loop_id TEXT REFERENCES loops(id) ON DELETE SET NULL;
ALTER TABLE attempts ADD COLUMN loop_id TEXT REFERENCES loops(id) ON DELETE SET NULL;
UPDATE people SET loop_id = (SELECT id FROM loops WHERE loops.id = people.project_id);
UPDATE attempts SET loop_id = (SELECT loops.id FROM tasks JOIN loops ON loops.id = tasks.project_id WHERE tasks.id = attempts.task_id);
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
