import type { DatabaseSync } from 'node:sqlite';

// Schema version 4: what waits for the owner's OK before it merges (docs/PRODUCT.md, "Approvals", decided 2026-12-22).
// `projects.approvals` is a JSON list of words, one for each kind of change that waits for the owner. The owner approves
// by default, so a project starts with high-risk changes waiting; an empty list means approvals are off for the project.
// A list and not a switch, so that the owner choosing what needs approval needs no second migration.

export const SQL = `ALTER TABLE projects ADD COLUMN approvals TEXT NOT NULL DEFAULT '["high_risk"]' CHECK (json_valid(approvals));`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
