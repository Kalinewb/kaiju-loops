import type { DatabaseSync } from 'node:sqlite';

// Schema version 3: a job can be of kind 'bisect' (find the task that broke the main line and revert it).
// The kind check is written into the text of the `jobs` table, and SQLite cannot change a check in place, so the table
// is rebuilt with the same columns, defaults, checks, foreign keys and four indexes as version 1 made it, except that
// the kind list has one more word.
//
// Why a rebuild with `PRAGMA defer_foreign_keys` and not `PRAGMA writable_schema`: the rebuild uses only ordinary
// statements, so a mistake fails the migration (it runs in one transaction and rolls back whole) instead of leaving a
// schema that looks right and is not. Editing the table text by hand can damage the data file, and nothing in a
// migration can prove the file is sound afterwards except by reading it all again.
//
// The care this needs: migrations run in one transaction with foreign keys on, and that cannot be switched off
// there. `model_runs.job_id` and `check_runs.job_id` point at `jobs(id)`, and a dropped table first deletes its
// rows, which would count as broken references. So:
//   1. `defer_foreign_keys = ON`: breaks are counted and only judged when the transaction ends. It switches itself
//      off at the end of the transaction, so it cannot leak to later work.
//   2. The rows are parked in a scratch table that has no references, `jobs` is dropped (its four indexes go with
//      it) and made again under its own name. Making it under a scratch name and renaming it would leave the count
//      of broken references standing, and the commit would fail whenever a run points at a job.
//   3. The rows go back with their own ids. Each one that a run points at settles one counted break, so the count
//      is zero when the transaction ends. Had a row been lost, the commit would be refused and nothing would change.
// The two tables that point at `jobs` have no cascade and no set-null action on it, so the drop deletes none of their
// rows, and they need no rebuild: their text names `jobs`, which exists again at the end. The table is made with its
// old name, so its text stays the one the first migration wrote, with one more word in the kind list.

const COLUMNS = 'id, kind, task_id, attempt_id, project_id, machine_id, priority, payload, state, lease_until, created_at, started_at, ended_at, result';

export const SQL = `
PRAGMA defer_foreign_keys = ON;
CREATE TABLE jobs_keep AS SELECT ${COLUMNS} FROM jobs;
DROP TABLE jobs;
CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('build','checks','review','merge','batch','deploy','role','plain','bisect')),
  task_id TEXT REFERENCES tasks(id),
  attempt_id TEXT REFERENCES attempts(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  machine_id TEXT REFERENCES machines(id),
  priority INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','leased','done','failed','lost')),
  lease_until INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  result TEXT CHECK (result IS NULL OR json_valid(result))
);
INSERT INTO jobs (${COLUMNS}) SELECT ${COLUMNS} FROM jobs_keep;
DROP TABLE jobs_keep;
CREATE INDEX idx_jobs_claim ON jobs(state, machine_id, kind, priority);
CREATE INDEX idx_jobs_lease ON jobs(state, lease_until);
CREATE INDEX idx_jobs_project ON jobs(project_id, created_at);
CREATE INDEX idx_jobs_task ON jobs(task_id);
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
