import type { DatabaseSync } from 'node:sqlite';

// Schema version 2: the path lists of the change rules (shared/guard.ts), each a JSON list of globs. A project says
// what is protected, where else its tests are and which files only grow; a task says which paths it opens.
// Only the owner may set `tasks.owner_allow_paths`: no job of a role and no result of a runner writes it.

const list = (table: string, name: string) => `ALTER TABLE ${table} ADD COLUMN ${name} TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(${name}));`;

export const SQL = [
  list('projects', 'protected_paths'),
  list('projects', 'test_paths'),
  list('projects', 'append_only_paths'),
  list('tasks', 'allow_paths'),
  list('tasks', 'owner_allow_paths'),
].join('\n');

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
