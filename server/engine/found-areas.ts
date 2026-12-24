// The sensitive files a reading found become a sensitive area in one press (server/routes/project-read.ts). The usual
// areas come with them when the project has none yet, since finishing the setup gives those only to a project without
// any (areas-default.ts). Everything added is one line in the undo log. A later press, after another reading, adds the
// found files no area holds yet to the button's own area, as one line of an ordinary change to that area (routes/areas.ts).
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Words } from '../../shared/api.ts';
import { unheldPaths } from '../../shared/risk.ts';
import { words } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { refusal } from '../http/refusal.ts';
import { FOUND_AREA_NAME, giveAreasIfNone, madeByFoundAreas } from './areas-default.ts';

/** As many paths as one area may hold (parseGlobs in server/routes/areas.ts). */
const MAX_PATHS = 20;

export interface FoundAreasUsed { changeId: string | null; note: { code: string } & Words }

const COLUMNS = ['project_id', 'name', 'globs', 'sort'];
const readArea = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM sensitive_areas WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

/** Adds the paths to the button's own area. Undo gives it its earlier paths. */
function extend(db: DatabaseSync, id: string, globs: readonly string[], paths: readonly string[], by: { actor: string; via: string }): FoundAreasUsed {
  const next = [...globs, ...paths];
  if (next.length > MAX_PATHS) return { changeId: null, note: words('found_areas_full') };
  const before = readArea(db, id);
  db.prepare('UPDATE sensitive_areas SET globs=? WHERE id=?').run(JSON.stringify(next), id);
  const changeId = record(db, { ...by, table: 'sensitive_areas', rowId: id, before, after: readArea(db, id) });
  return { changeId, note: words('found_areas_more') };
}

/**
 * Adds an area that holds the found paths no area holds yet, or adds them to the one an earlier press made. Call it in
 * the caller's transaction.
 */
export function useFoundAreas(db: DatabaseSync, projectId: string, paths: readonly string[], by: { actor: string; via: string }): FoundAreasUsed {
  const have = db.prepare('SELECT id, name, globs FROM sensitive_areas WHERE project_id=?').all(projectId) as unknown as { id: string; name: string; globs: string }[];
  // As the areas are before this press: the usual ones a first press adds below are not counted.
  const left = unheldPaths(have.map((a) => ({ globs: JSON.parse(a.globs) as string[] })), paths);
  if (left.length === 0) return { changeId: null, note: words('found_areas_there') };
  const named = have.find((a) => a.name.toLowerCase() === FOUND_AREA_NAME);
  if (named) {
    if (!madeByFoundAreas(db, named.id)) return { changeId: null, note: words('area_same', { id: named.id }) };
    return extend(db, named.id, JSON.parse(named.globs) as string[], left, by);
  }

  giveAreasIfNone(db, projectId);
  const { n } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS n FROM sensitive_areas WHERE project_id=?').get(projectId) as { n: number };
  db.prepare('INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES (?,?,?,?,?)')
    .run(randomUUID(), projectId, FOUND_AREA_NAME, JSON.stringify(left), n);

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
