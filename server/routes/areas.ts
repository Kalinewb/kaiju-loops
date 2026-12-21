// Sensitive areas of a project (docs/design/screens.md, Loop page): named sets of paths that get extra care.
// Every change is one line in the undo log, so one Undo takes it back, and the open screens are told.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { validateChange } from '../../shared/setup-schema.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { words } from '../../shared/words.ts';

/** One sensitive area as the screen shows it. */
export interface AreaView { id: string; name: string; globs: string[] }
export interface AreaChanged { changeId: string | null; note: { code: string } & Words }

const COLUMNS = ['project_id', 'name', 'globs', 'sort'];
const readArea = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM sensitive_areas WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

registerUndoable('sensitive_areas', {
  topic: 'loops',
  read: readArea,
  write(db, id, row) {
    if (row === null) { db.prepare('DELETE FROM sensitive_areas WHERE id=?').run(id); return; }
    const values = COLUMNS.map((c) => row[c] as SQLInputValue);
    try {
      if (readArea(db, id)) db.prepare(`UPDATE sensitive_areas SET ${COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
      else db.prepare(`INSERT INTO sensitive_areas (id, ${COLUMNS.join(', ')}) VALUES (?,${COLUMNS.map(() => '?').join(',')})`).run(id, ...values);
    } catch { throw refusal(409, 'restore_need_gone'); }
  },
});

function projectOf(db: DatabaseSync, named: string): string {
  const row = db.prepare('SELECT id FROM projects WHERE id=? OR key=? ORDER BY id=? DESC').get(named, named, named) as { id: string } | undefined;
  if (!row) throw refusal(404, 'refusal_project_gone');
  return row.id;
}

function list(db: DatabaseSync, project: string): AreaView[] {
  const rows = db.prepare('SELECT id, name, globs FROM sensitive_areas WHERE project_id=? ORDER BY sort, rowid').all(project) as unknown as { id: string; name: string; globs: string }[];
  return rows.map((r) => ({ id: r.id, name: r.name, globs: JSON.parse(r.globs) as string[] }));
}

function parseName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > 60 || /[\r\n]/.test(s)) throw refusal(400, 'area_no_name');
  return s;
}

function parseGlobs(v: unknown): string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 20 || !v.every((g) => typeof g === 'string' && g.trim())) throw refusal(400, 'area_bad_paths');
  const checked = validateChange('project', { owner_only_paths: v });
  if (!checked.ok) throw refusal(400, 'area_bad_paths');
  const paths = checked.change.owner_only_paths;
  if (!Array.isArray(paths) || paths.length < 1) throw refusal(400, 'area_bad_paths');
  return paths.map(String);
}

export function areaRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  function change<T extends AreaChanged>(c: Context<Env>, work: () => T, status: 200 | 201 = 200) {
    const done = transaction(db, work);
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done, status);
  }

  app.get('/api/projects/:project/areas', (c) => c.json({ areas: list(db, projectOf(db, c.req.param('project'))) }));

  app.post('/api/projects/:project/areas', async (c) => {
    const body = await jsonObject(c);
    const project = projectOf(db, c.req.param('project'));
    const name = parseName(body.name);
    const globs = parseGlobs(body.globs);
    const id = randomUUID();
    return change(c, () => {
      const same = db.prepare('SELECT id FROM sensitive_areas WHERE project_id=? AND lower(name)=lower(?)').get(project, name) as { id: string } | undefined;
      if (same) return { id: same.id, changeId: null, note: words('area_same', { id: same.id }) };
      const { n } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS n FROM sensitive_areas WHERE project_id=?').get(project) as { n: number };
      db.prepare('INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES (?,?,?,?,?)').run(id, project, name, JSON.stringify(globs), n);
      const changeId = record(db, { ...by(c), table: 'sensitive_areas', rowId: id, before: null, after: readArea(db, id) });
      return { id, changeId, note: words('area_added', { id }) };
    }, 201);
  });

  app.delete('/api/areas/:id', (c) => {
    const id = c.req.param('id');
    return change(c, () => {
      const before = readArea(db, id);
      if (!before) throw refusal(404, 'refusal_area_gone');
      db.prepare('DELETE FROM sensitive_areas WHERE id=?').run(id);
      const changeId = record(db, { ...by(c), table: 'sensitive_areas', rowId: id, before, after: null });
      return { changeId, note: words('area_removed', { id }) };
    });
  });
}
