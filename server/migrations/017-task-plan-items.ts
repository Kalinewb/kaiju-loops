import type { DatabaseSync } from 'node:sqlite';

// Schema version 17: which part of the plan a task builds (server/engine/roles/goals.ts). A task builds at most one part,
// and a task without a row builds none that is known. The row goes with its task or with its item.
//
// A table of its own and not a column of `tasks`: the Undo of a task's change compares the whole row, so a new column would
// make the changes recorded before it no longer match.
export const SQL = `
CREATE TABLE task_plan_items (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  plan_item_id TEXT NOT NULL REFERENCES plan_items(id) ON DELETE CASCADE
);
CREATE INDEX idx_task_plan_items_item ON task_plan_items(plan_item_id);
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
