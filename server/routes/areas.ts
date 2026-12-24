// Sensitive areas of a project (docs/design/screens.md, Loop page): named sets of paths that get extra care.
// Every change is one line in the undo log, so one Undo takes it back, and the open screens are told.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { matchTech } from '../../shared/assign.ts';
import { validateChange } from '../../shared/setup-schema.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { readMatch } from '../engine/assign.ts';
import { projectOf } from './project-of.ts';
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

// A change of an area is one undo line with the area and every rule that had to follow its new name. A rule names its area
// by text, so these are put back together.
interface FollowingRule { match: string; label_plain: string; label_tech: string }
interface AreaChange extends Row { project_id: string; name: string; globs: string; rules: Record<string, FollowingRule> }

const RULE_PARTS = 'match, label_plain, label_tech';

/** Another area of the project that has this name, letter case ignored. */
const nameTaken = (db: DatabaseSync, project: string, name: string, id: string): boolean =>
  db.prepare('SELECT 1 FROM sensitive_areas WHERE project_id=? AND lower(name)=lower(?) AND id<>?').get(project, name, id) !== undefined;

registerUndoable('area_change', {
  topic: 'loops',
  // The recorded row says which rules to read; a missing area or rule reads as gone, so the Undo is refused.
  read(db, id, recorded) {
    const area = db.prepare('SELECT project_id, name, globs FROM sensitive_areas WHERE id=?').get(id) as Row | undefined;
    if (!area) return null;
    const rules: Row = {};
    for (const rule of Object.keys((recorded as AreaChange).rules)) {
      const now = db.prepare(`SELECT ${RULE_PARTS} FROM assign_rules WHERE id=?`).get(rule) as Row | undefined;
      if (!now) return null;
      rules[rule] = { ...now };
    }
    return { ...area, rules };
  },
  write(db, id, row) {
    const to = row as AreaChange;
    if (nameTaken(db, to.project_id, to.name, id)) throw refusal(409, 'area_name_taken');
    writeChange(db, id, to);
  },
});

function writeChange(db: DatabaseSync, id: string, to: AreaChange): void {
  db.prepare('UPDATE sensitive_areas SET name=?, globs=? WHERE id=?').run(to.name, to.globs, id);
  const put = db.prepare('UPDATE assign_rules SET match=?, label_plain=?, label_tech=? WHERE id=?');
  for (const [rule, r] of Object.entries(to.rules)) put.run(r.match, r.label_plain, r.label_tech, rule);
}

/** The stored rules of the project that name the area; a match the engine cannot read names none. */
function rulesNaming(db: DatabaseSync, project: string, area: string): (FollowingRule & { id: string })[] {
  const rows = db.prepare(`SELECT id, ${RULE_PARTS} FROM assign_rules WHERE project_id=?`).all(project) as unknown as (FollowingRule & { id: string })[];
  return rows.filter((r) => readMatch(r.match)?.area === area.trim().toLowerCase());
}

/** The rules of the project that name the area `from`, as they are and as they read once it is called `to`. */
function followingRules(db: DatabaseSync, project: string, from: string, to: string) {
  const was: AreaChange['rules'] = {}, next: AreaChange['rules'] = {};
  // What the rule form writes in front of the arrow; a label of the owner's own stays as it is.
  const start = `Work in ${from} → `;
  const relabel = (label: string) => (label.startsWith(start) ? `Work in ${to} → ${label.slice(start.length)}` : label);
  for (const { id, ...rule } of rulesNaming(db, project, from)) {
    const stored = JSON.parse(rule.match) as object;
    const match = { ...stored, area: to };
    // The form's technical line begins with the match itself, which may spell the area in another letter case.
    const made = `${matchTech(stored)} → `;
    const relabelTech = (label: string) => (label.slice(0, made.length).toLowerCase() === made.toLowerCase()
      ? `${matchTech(match)} → ${label.slice(made.length)}` : relabel(label));
    const after = { match: JSON.stringify(match), label_plain: relabel(rule.label_plain), label_tech: relabelTech(rule.label_tech) };
    if (after.match === rule.match && after.label_plain === rule.label_plain && after.label_tech === rule.label_tech) continue;
    was[id] = rule;
    next[id] = after;
  }
  return { was, next };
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

  app.patch('/api/areas/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    return change(c, () => {
      const before = readArea(db, id);
      if (!before) throw refusal(404, 'refusal_area_gone');
      const project = String(before.project_id), oldName = String(before.name), oldGlobs = String(before.globs);
      const name = 'name' in body ? parseName(body.name) : oldName;
      const globs = 'globs' in body ? JSON.stringify(parseGlobs(body.globs)) : oldGlobs;
      if (name === oldName && globs === oldGlobs) return { changeId: null, note: words('area_unchanged', { id }) };
      if (name !== oldName && nameTaken(db, project, name, id)) throw refusal(409, 'area_name_taken');
      const rules = name === oldName ? { was: {}, next: {} } : followingRules(db, project, oldName, name);
      const was: AreaChange = { project_id: project, name: oldName, globs: oldGlobs, rules: rules.was };
      const now: AreaChange = { project_id: project, name, globs, rules: rules.next };
      writeChange(db, id, now);
      const changeId = record(db, { ...by(c), table: 'area_change', rowId: id, before: was, after: now });
      return { changeId, note: words('area_changed', { id, count: Object.keys(rules.next).length }) };
    });
  });

  app.delete('/api/areas/:id', (c) => {
    const id = c.req.param('id');
    return change(c, () => {
      const before = readArea(db, id);
      if (!before) throw refusal(404, 'refusal_area_gone');
      // The rules stay as they are, so Undo makes them match again; the note says how many match nothing until then.
      const count = rulesNaming(db, String(before.project_id), String(before.name)).length;
      db.prepare('DELETE FROM sensitive_areas WHERE id=?').run(id);
      const changeId = record(db, { ...by(c), table: 'sensitive_areas', rowId: id, before, after: null });
      return { changeId, note: words('area_removed', { id, count }) };
    });
  });
}
