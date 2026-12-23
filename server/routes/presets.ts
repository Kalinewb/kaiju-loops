// The owner's own presets ("Save this setup as my preset" on the Loop page): save a loop's working team, list the saved
// ones, remove one, and carry one as a file to another VibMngr (shared/preset-file.ts). Built-in teams are never listed,
// removed or exported here. Saving, importing and removing are each one line in the undo log, so one Undo takes them
// back, and the open screens are told.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { presetFileName, presetFileText, readPresetFile } from '../../shared/preset-file.ts';
import { PERSON_TEMPLATES, presetPeopleLine } from '../../shared/presets.ts';
import { SETUP, TEAM_MAX, validateChange, type TeamMember } from '../../shared/setup-schema.ts';
import { words } from '../../shared/words.ts';
import type { Words } from '../../shared/api.ts';
import { record, registerUndoable, type Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { knownPeople, OF_TEAM } from '../engine/team.ts';
import { HttpError, jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';
import { projectOf } from './project-of.ts';

/** One of the owner's presets as the list shows it. `usedBy` holds the names of the projects whose loop has it. */
export interface PresetView { id: string; name: string; line: string; people: string; usedBy: string[] }
export interface PresetChanged { changeId: string; note: { code: string } & Words }

const COLUMNS = ['name', 'line', 'people', 'defaults', 'builtin'] as const;
const NAME_MAX = SETUP.preset.fields.find((f) => f.key === 'name')!.validation.maxLength!;

const readPreset = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM presets WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

/**
 * The projects with a loop that has this preset, each once. Every loop counts, not only the Build loop (so by project_id):
 * a preset any loop still has cannot be removed.
 */
const usedBy = (db: DatabaseSync, id: string): string[] =>
  (db.prepare('SELECT p.name FROM projects p WHERE EXISTS (SELECT 1 FROM loops l WHERE l.project_id=p.id AND l.preset_id=?) ORDER BY p.name, p.id')
    .all(id) as { name: string }[]).map((p) => p.name);

/** Names are the same in any letter case. Compared here because SQLite's lower() only knows the English letters. */
const nameTaken = (db: DatabaseSync, name: string): boolean => {
  const fold = (s: string) => s.normalize('NFC').toLowerCase();
  return (db.prepare('SELECT name FROM presets').all() as { name: string }[]).some((p) => fold(p.name) === fold(name));
};

function refuseInUse(db: DatabaseSync, id: string): void {
  const projects = usedBy(db, id);
  if (projects.length) throw refusal(409, 'preset_in_use', { projects: projects.join(', ') });
}

registerUndoable('presets', {
  topic: 'loops',
  read: readPreset,
  // A preset is only ever made or removed, so a row is never written over one that is there.
  write(db, id, row) {
    if (row === null) {
      refuseInUse(db, id);
      db.prepare('DELETE FROM presets WHERE id=?').run(id);
      return;
    }
    if (nameTaken(db, String(row.name))) throw refusal(409, 'restore_newer_work');
    db.prepare(`INSERT INTO presets (id, ${COLUMNS.join(', ')}) VALUES (?,${COLUMNS.map(() => '?').join(',')})`)
      .run(id, ...COLUMNS.map((c) => row[c] as SQLInputValue));
  },
});

function list(db: DatabaseSync): PresetView[] {
  const rows = db.prepare('SELECT id, name, line, people FROM presets WHERE builtin=0 ORDER BY name, id')
    .all() as { id: string; name: string; line: string; people: string }[];
  return rows.map((r) => ({ id: r.id, name: r.name, line: r.line, people: presetPeopleLine(knownPeople(r.people)), usedBy: usedBy(db, r.id) }));
}

/**
 * The working people of a project as a preset holds them: each ready-made job once, in the team's order, with the counts
 * added up. A job the owner wrote cannot be in a preset; `left` names the people who have one.
 */
function teamOf(db: DatabaseSync, project: string): { people: TeamMember[]; left: string[] } {
  const rows = db.prepare(`SELECT template, name, count FROM people WHERE ${OF_TEAM} AND working=1 ORDER BY sort, rowid`)
    .all(project) as { template: string; name: string; count: number }[];
  const counts = new Map<string, number>();
  const left: string[] = [];
  for (const p of rows) {
    if (!Object.hasOwn(PERSON_TEMPLATES, p.template)) left.push(p.name);
    else counts.set(p.template, Math.min((counts.get(p.template) ?? 0) + p.count, TEAM_MAX));
  }
  return { people: [...counts].map(([template, count]) => ({ template, count })), left };
}

/** The name and line that arrived, checked by the settings schema. Nothing else may be sent. */
function wordsGiven(body: Record<string, unknown>): { name: string; line: string } {
  if (Object.keys(body).some((k) => k !== 'name' && k !== 'line')) throw refusal(400, 'preset_unknown_field');
  return checked({ name: body.name ?? '', line: body.line === undefined ? '' : body.line }) as { name: string; line: string };
}

/** A preset's values as they are to be stored, or the settings schema's refusal. */
function checked(preset: Record<string, unknown>): Record<string, unknown> {
  const result = validateChange('preset', preset);
  if (!result.ok) {
    const first = Object.values(result.errors)[0]; // the schema's own code and wordings, passed on as they are
    throw new HttpError(400, first.plain, { code: first.code, tech: first.tech });
  }
  return result.change;
}

function insert(db: DatabaseSync, id: string, name: string, line: string, people: TeamMember[]): void {
  db.prepare("INSERT INTO presets (id, name, line, people, defaults, builtin) VALUES (?,?,?,?,'{}',0)")
    .run(id, name, line, JSON.stringify(people));
}

/** The name, or the name with ' (2)', ' (3)' and so on while it is taken, never longer than a name may be. */
function freeName(db: DatabaseSync, name: string): string {
  let free = name;
  for (let n = 2; nameTaken(db, free); n++) {
    const tail = ` (${n})`;
    // A cut never leaves half of a two-part character behind.
    free = `${name.slice(0, NAME_MAX - tail.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}${tail}`;
  }
  return free;
}

export function presetRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  function changed<T extends PresetChanged>(c: Context<Env>, done: T, status: 200 | 201) {
    ctx.publish({ topic: 'loops' });
    c.header('X-Change-Id', done.changeId);
    return c.json(done, status);
  }

  app.get('/api/presets', (c) => c.json({ presets: list(db) }));

  app.post('/api/projects/:project/presets', async (c) => {
    const body = await jsonObject(c);
    const project = projectOf(db, c.req.param('project'));
    const given = wordsGiven(body);
    const id = randomUUID();
    const done = transaction(db, () => {
      if (nameTaken(db, given.name)) throw refusal(409, 'preset_name_taken', { name: given.name });
      const { people, left } = teamOf(db, project);
      if (!people.length) throw refusal(409, 'preset_nobody');
      insert(db, id, given.name, given.line, people);
      const changeId = record(db, { ...by(c), table: 'presets', rowId: id, before: null, after: readPreset(db, id) });
      return { id, changeId, note: words('preset_saved', { id, left: left.join(', ') }) };
    });
    return changed(c, done, 201);
  });

  app.get('/api/presets/:id/file', (c) => {
    const row = readPreset(db, c.req.param('id'));
    if (!row || row.builtin) throw refusal(404, 'preset_gone');
    const name = String(row.name);
    return c.body(presetFileText({ name, line: String(row.line), people: knownPeople(row.people) }), 200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${presetFileName(name)}"`,
    });
  });

  app.post('/api/presets/import', async (c) => {
    const body = await jsonObject(c);
    const read = readPresetFile(body.file);
    if (!read.ok) throw refusal(400, read.code, { problem: read.problem });
    const given = checked(read.preset) as unknown as { name: string; line: string; people: TeamMember[] };
    const id = randomUUID();
    const done = transaction(db, () => {
      const name = freeName(db, given.name);
      insert(db, id, name, given.line, given.people);
      const changeId = record(db, { ...by(c), table: 'presets', rowId: id, before: null, after: readPreset(db, id) });
      return { id, left: read.left, changeId, note: words('preset_imported', { id, name, left: read.left }) };
    });
    return changed(c, done, 201);
  });

  app.delete('/api/presets/:id', (c) => {
    const id = c.req.param('id');
    const done = transaction(db, () => {
      const before = readPreset(db, id);
      if (!before) throw refusal(404, 'preset_gone');
      if (before.builtin) throw refusal(409, 'preset_builtin');
      refuseInUse(db, id);
      db.prepare('DELETE FROM presets WHERE id=?').run(id);
      const changeId = record(db, { ...by(c), table: 'presets', rowId: id, before, after: null });
      return { changeId, note: words('preset_removed', { id }) };
    });
    return changed(c, done, 200);
  });
}
