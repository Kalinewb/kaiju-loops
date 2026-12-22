// One project lookup for the routes that take a project's id or its key in the address.
import type { DatabaseSync } from 'node:sqlite';
import { refusal } from '../http/refusal.ts';
import type { WordCode } from '../../shared/words.ts';

/** The project's id for a name that is its id or its key; an id match wins over a key match. 404 when there is none, or the given status. */
export function projectOf(db: DatabaseSync, named: string, gone: WordCode = 'refusal_project_gone', status: 400 | 404 = 404): string {
  const row = db.prepare('SELECT id FROM projects WHERE id=? OR key=? ORDER BY id=? DESC').get(named, named, named) as { id: string } | undefined;
  if (!row) throw refusal(status, gone);
  return row.id;
}
