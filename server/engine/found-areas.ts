// The sensitive files a reading found become a sensitive area in one press (server/routes/project-read.ts). The usual
// areas come with them when the project has none yet, since finishing the setup gives those only to a project without
// any (areas-default.ts). Everything added is one line in the undo log.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Words } from '../../shared/api.ts';
import { words } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { refusal } from '../http/refusal.ts';
import { giveAreasIfNone } from './areas-default.ts';

export const FOUND_AREA_NAME = 'found in the code';

export interface FoundAreasUsed { changeId: string | null; note: { code: string } & Words }

const COLUMNS = ['project_id', 'name', 'globs', 'sort'];
/** The most paths the Loop page lets one area hold (server/routes/areas.ts). */
const AREA_PATHS = 20;

const unslashed = (path: string) => path.replace(/(?<!\/)\/+$/, '');

// A found path may be a file or a folder, and the server cannot look. An area path covers only what it matches
// (shared/risk.ts), so each one that does not end in '*' also gets the pattern for what lies inside it. When that is
// more than one area holds, one wider pattern a path covers both.
function globsFor(paths: readonly string[]): string[] {
  const open = paths.filter((p) => !p.endsWith('*'));
  const both = [...new Set([...paths, ...open.map((p) => `${unslashed(p)}/*`)])];
  return both.length <= AREA_PATHS ? both : [...new Set(paths.map((p) => (p.endsWith('*') ? p : `${unslashed(p)}*`)))];
}

const readArea = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM sensitive_areas WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

/** Adds an area that holds the found paths. Call it in the caller's transaction. */
export function useFoundAreas(db: DatabaseSync, projectId: string, paths: readonly string[], by: { actor: string; via: string }): FoundAreasUsed {
  const have = db.prepare('SELECT id, name, globs FROM sensitive_areas WHERE project_id=?').all(projectId) as unknown as { id: string; name: string; globs: string }[];
  const holds = have.some((a) => { const globs = JSON.parse(a.globs) as string[]; return paths.every((p) => globs.includes(p) || globs.includes(`${unslashed(p)}*`)); });
  if (holds) return { changeId: null, note: words('found_areas_there') };
  const named = have.find((a) => a.name.toLowerCase() === FOUND_AREA_NAME);
  if (named) return { changeId: null, note: words('area_same', { id: named.id }) };

  giveAreasIfNone(db, projectId);
  const { n } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS n FROM sensitive_areas WHERE project_id=?').get(projectId) as { n: number };
  db.prepare('INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES (?,?,?,?,?)')
    .run(randomUUID(), projectId, FOUND_AREA_NAME, JSON.stringify(globsFor(paths)), n);

  const before = new Set(have.map((a) => a.id));
  const ids = (db.prepare('SELECT id FROM sensitive_areas WHERE project_id=? ORDER BY sort, rowid').all(projectId) as { id: string }[])
    .map((a) => a.id).filter((id) => !before.has(id));
  const added = Object.fromEntries(ids.map((id) => [id, readArea(db, id)]));
  const changeId = record(db, { ...by, table: 'found_areas', rowId: ids.join(','), before: null, after: added });
  return { changeId, note: words('found_areas_added', { count: ids.length }) };
}

// The row id lists the areas added together and the row is { area id: the area as it was added }.
registerUndoable('found_areas', {
  topic: 'loops',
  read(db, ids) {
    const found: Row = {};
    for (const id of ids.split(',')) {
      const row = readArea(db, id);
      if (row) found[id] = row;
    }
    return Object.keys(found).length ? found : null;
  },
  write(db, ids, row) {
    if (row === null) {
      const remove = db.prepare('DELETE FROM sensitive_areas WHERE id=?');
      for (const id of ids.split(',')) remove.run(id);
      return;
    }
    const areas = ids.split(',').map((id) => ({ id, row: row[id] as Row }));
    const project = String(areas[0]!.row.project_id);
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) throw refusal(409, 'restore_need_gone');
    const taken = db.prepare('SELECT 1 FROM sensitive_areas WHERE project_id=? AND lower(name)=lower(?)');
    if (areas.some((a) => taken.get(project, String(a.row.name)))) throw refusal(409, 'undo_changed_since', { table: 'found_areas' });
    const insert = db.prepare(`INSERT INTO sensitive_areas (id, ${COLUMNS.join(', ')}) VALUES (?,${COLUMNS.map(() => '?').join(',')})`);
    for (const a of areas) insert.run(a.id, ...COLUMNS.map((c) => a.row[c] as SQLInputValue));
  },
});
