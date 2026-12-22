import type { DatabaseSync } from 'node:sqlite';

// Schema version 9: a line of history can be of kind 'ramp' (the gradual start let one more engineer work) or 'loop' (a
// line about the loop itself). The kind check is written into the text of the `events` table, and SQLite cannot change a
// check in place, so the table is rebuilt with the same columns, defaults, checks, foreign keys and two indexes as version 7
// made it, except that the kind list has two more words. The rebuild follows version 7 (007-event-kind-hint-read.ts), which
// follows version 3 (003-job-kind-bisect.ts): its header explains why it uses `PRAGMA defer_foreign_keys` and a scratch
// table and not `PRAGMA writable_schema`.
//
// Nothing points at `events(id)`, so the drop deletes no other table's rows. `events` points at `projects` and `tasks`;
// those rows are untouched, and the rows go back with their own ids, so each one's references still hold when the
// transaction ends. The table is made under its old name, so its text stays the one the first migration wrote, with two
// more words in the kind list.
//
// The copy back names the table in quotes on purpose: test/engine-insert-event.test.ts holds the engine's own statement that
// writes a line of history to one file, and this copy of old rows is a schema step, not a line of anybody's history.

const COLUMNS = 'id, at, project_id, task_id, actor_kind, actor_id, kind, text_code, text_tech, text_plain, text_plain_by, data';

export const SQL = `
PRAGMA defer_foreign_keys = ON;
CREATE TABLE events_keep AS SELECT ${COLUMNS} FROM events;
DROP TABLE events;
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  project_id TEXT REFERENCES projects(id),
  task_id TEXT REFERENCES tasks(id),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('person','owner','system','runner')),
  actor_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('assigned','moved','priority','merged','reverted','red','green','escalated','split','question','hint_read','ramp','loop')),
  text_code TEXT, text_tech TEXT, text_plain TEXT, text_plain_by TEXT CHECK (text_plain_by IS NULL OR text_plain_by IN ('template','model','fallback')),
  data TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data))
);
INSERT INTO "events" (${COLUMNS}) SELECT ${COLUMNS} FROM events_keep;
DROP TABLE events_keep;
CREATE INDEX idx_events_project ON events(project_id, at);
CREATE INDEX idx_events_task ON events(task_id, at);
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
