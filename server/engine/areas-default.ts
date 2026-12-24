// The three sensitive areas a project starts with, given when its setup is finished (docs/design/screens.md, Loop page),
// and what counts as untouched when the start of a project is taken back.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { standingLines } from '../changes.ts';

/** The area that "Use these areas" makes from the sensitive files a reading found (found-areas.ts). */
export const FOUND_AREA_NAME = 'found in the code';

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

/** True when that button made this area: the undo line of the press holds it, under the button's name. */
export function madeByFoundAreas(db: DatabaseSync, areaId: string): boolean {
  return db.prepare("SELECT 1 FROM changes WHERE table_name='found_areas' AND json_extract(after, ?)=?")
    .get(`$."${areaId}".name`, FOUND_AREA_NAME) !== undefined;
}

/**
 * Every path the button has put in this area, from the undo lines it wrote: the press that made the area and the later
 * ones that added to it. The readings are not asked: they are gone once the project was removed and brought back.
 */
function pressedPaths(db: DatabaseSync, areaId: string): Set<string> {
  const lines = db.prepare(`SELECT json_extract(after, ?) AS globs FROM changes WHERE table_name='found_areas'
    UNION ALL SELECT json_extract(after, '$.globs') FROM changes WHERE table_name='sensitive_areas' AND row_id=?`)
    .all(`$."${areaId}".globs`, areaId) as { globs: string | null }[];
  return new Set(lines.flatMap(({ globs }) => (globs ? JSON.parse(globs) as string[] : [])));
}

interface Stored { id: string; name: string; globs: string; sort: number }

/** The button's own area as the button left it: no change by a person stands, and the button put every path there. */
function foundUntouched(db: DatabaseSync, area: Stored): boolean {
  if (area.name !== FOUND_AREA_NAME || !madeByFoundAreas(db, area.id) || standingLines(db, 'area_change', area.id).length) return false;
  const pressed = pressedPaths(db, area.id);
  return (JSON.parse(area.globs) as string[]).every((glob) => pressed.has(glob));
}

/**
 * True when the project's areas are the unchanged defaults, alone or followed by the area "Use these areas" made, so
 * taking back the project's start may remove them.
 */
export function areasAreUntouched(db: DatabaseSync, projectId: string): boolean {
  const have = db.prepare('SELECT id, name, globs, sort FROM sensitive_areas WHERE project_id=? ORDER BY sort, rowid').all(projectId) as unknown as Stored[];
  const usual = have.slice(0, DEFAULT_AREAS.length), more = have.slice(DEFAULT_AREAS.length);
  return usual.length === DEFAULT_AREAS.length
    && usual.every((r, i) => r.name === DEFAULT_AREAS[i].name && r.sort === i + 1 && r.globs === JSON.stringify(DEFAULT_AREAS[i].globs))
    && (more.length === 0 || (more.length === 1 && foundUntouched(db, more[0]!)));
}
