import type { DatabaseSync } from 'node:sqlite';
import { BUILTIN_PRESETS } from '../shared/presets.ts';
import { transaction } from './db.ts';

/**
 * Puts the built-in teams ("Start from a team") into the `presets` table. A row that is already there is never
 * touched, so a name, line or team the owner changed stays; a built-in row that is missing is added again.
 */
export function seedPresets(db: DatabaseSync): void {
  const insert = db.prepare("INSERT OR IGNORE INTO presets (id, name, line, people, defaults, builtin) VALUES (?, ?, ?, ?, '{}', 1)");
  transaction(db, () => {
    for (const p of BUILTIN_PRESETS) insert.run(p.id, p.name, p.line, JSON.stringify(p.people));
  });
}
