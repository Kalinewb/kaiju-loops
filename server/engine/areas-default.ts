// The three sensitive areas a project starts with, given when its setup is finished (docs/design/screens.md, Loop page).
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_AREAS: readonly { name: string; globs: readonly string[] }[] = [
  { name: 'login and tokens', globs: ['**/auth/**', '**/login*', '**/*token*', '**/*secret*'] },
  { name: 'database changes', globs: ['**/migrations/**', '**/*.sql', '**/schema*'] },
  { name: 'deploy scripts', globs: ['deploy/**', '**/deploy*', '.github/workflows/**'] },
];

/** Adds the default areas when the project has none at all (Undo of Finish leaves them, so finishing again adds none). */
export function giveAreasIfNone(db: DatabaseSync, projectId: string): number {
  if (db.prepare('SELECT 1 FROM sensitive_areas WHERE project_id=?').get(projectId)) return 0;
  const insert = db.prepare('INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES (?,?,?,?,?)');
  DEFAULT_AREAS.forEach((a, i) => insert.run(randomUUID(), projectId, a.name, JSON.stringify(a.globs), i + 1));
  return DEFAULT_AREAS.length;
}

/** True when the project's areas are exactly the defaults, so taking back the project's start may remove them. */
export function areasAreUntouched(db: DatabaseSync, projectId: string): boolean {
  const have = db.prepare('SELECT name, globs, sort FROM sensitive_areas WHERE project_id=? ORDER BY sort, rowid').all(projectId) as unknown as { name: string; globs: string; sort: number }[];
  return have.length === DEFAULT_AREAS.length && have.every((r, i) => r.name === DEFAULT_AREAS[i].name && r.sort === i + 1 && r.globs === JSON.stringify(DEFAULT_AREAS[i].globs));
}
