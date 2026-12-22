// The loop settings routes (the 'loop' kind of shared/setup-schema.ts): read and change a loop's preset, goal, finish
// date, share of the week and pace. Built like server/routes/projects.ts: a change is checked with the schema, writes one
// undo line and tells the open screens; sending what is stored changes nothing and leaves no line. Undo puts back
// these ten columns only, never the loop's state or its reason, so undoing after a Stop does not start the loop again.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { SETUP, isShown, validateChange } from '../../shared/setup-schema.ts';
import type { Option, SettingsChange, TeamMember } from '../../shared/setup-schema.ts';
import { presetPeopleLine } from '../../shared/presets.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';

export interface LoopSettingsValues {
  preset_id: string | null; goal: string; finish_by: number | null; week_share: number;
  engineers_max: number; max_attempts: number; batch_merges: number; batch_age_s: number;
  stuck_failures: number | null; stuck_hours: number | null;
}
export interface LoopSettingsView { values: LoopSettingsValues; choices: { presets: Option[] } }



/** The refusal for each value the chosen goal can hide. Only these two fields of the loop form have a `showIf`. */
const HIDDEN = { finish_by: 'loop_finish_hidden', week_share: 'loop_share_hidden' } as const;

const FIELDS = ['preset_id', 'goal', 'finish_by', 'week_share', 'engineers_max', 'max_attempts', 'batch_merges', 'batch_age_s', 'stuck_failures', 'stuck_hours'] as const;

/** Its own undo table name: the loops table of server/routes/loops.ts undoes state, this one never does. */
const UNDO_TABLE = 'loop_settings';

/** The people column as a list; anything else counts as no people. */
function peopleOf(raw: unknown): TeamMember[] {
  try {
    const list: unknown = JSON.parse(String(raw ?? ''));
    return Array.isArray(list) ? list.filter((m): m is TeamMember => !!m && typeof m === 'object' && typeof (m as TeamMember).template === 'string' && typeof (m as TeamMember).count === 'number') : [];
  } catch { return []; }
}

const presets = (db: DatabaseSync): Option[] =>
  (db.prepare('SELECT id, name, line, people FROM presets ORDER BY builtin DESC, name, id').all() as { id: string; name: string; line: string | null; people: string | null }[]).map((p) => {
    const people = presetPeopleLine(peopleOf(p.people));
    const help = [(p.line ?? '').trim(), people ? `People: ${people}.` : ''].filter(Boolean).join(' ');
    return help ? { value: p.id, label: p.name, help } : { value: p.id, label: p.name };
  });

/** The ten stored values of a project's loop, or null when it has no loop. */
function readSettings(db: DatabaseSync, project: string): Row | null {
  const row = db.prepare(`SELECT ${FIELDS.join(', ')} FROM loops WHERE project_id=?`).get(project) as Row | undefined;
  return row ? { ...row } : null;
}

function writeSettings(db: DatabaseSync, project: string, row: Row | null): void {
  if (row === null) return; // the loop itself is not made or removed here
  if (row.preset_id !== null && row.preset_id !== undefined && !db.prepare('SELECT 1 FROM presets WHERE id=?').get(row.preset_id as string)) {
    throw refusal(409, 'restore_team_gone');
  }
  try {
    db.prepare(`UPDATE loops SET ${FIELDS.map((f) => `${f}=?`).join(', ')} WHERE project_id=?`)
      .run(...FIELDS.map((f) => row[f] as SQLInputValue), project);
  } catch { throw refusal(409, 'restore_team_gone'); }
}
registerUndoable(UNDO_TABLE, { topic: 'loops', read: readSettings, write: writeSettings });

function find(db: DatabaseSync, project: string): Row {
  const row = readSettings(db, project);
  if (!row) throw refusal(404, 'refusal_project_gone');
  return row;
}

export function loopSettingsRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish' | 'now'>): void {
  const { db } = ctx;
  const view = (project: string): LoopSettingsView =>
    ({ values: find(db, project) as unknown as LoopSettingsValues, choices: { presets: presets(db) } });

  app.get('/api/loops/:project/settings', (c) => c.json(view(c.req.param('project'))));

  app.patch('/api/loops/:project/settings', async (c: Context<Env>) => {
    const project = c.req.param('project')!;
    find(db, project);
    const result = validateChange('loop', await jsonObject(c), { choices: { presets: presets(db) }, now: ctx.now() });
    if (!result.ok) {
      const first = Object.values(result.errors)[0]; // the schema's own code and wordings, passed on as they are
      throw new HttpError(400, first.plain, { code: first.code, tech: first.tech });
    }
    const given: SettingsChange = result.change;
    const changeId = transaction(db, () => {
      const before = find(db, project);
      const keys = Object.keys(given);
      // A value the chosen goal hides would be stored and never shown: refuse it. The stored value again is no change.
      const merged = { ...before, ...given };
      for (const f of SETUP.loop.fields) {
        if (Object.hasOwn(given, f.key) && given[f.key] !== before[f.key as string] && !isShown('loop', f, merged)) {
          throw refusal(400, HIDDEN[f.key as keyof typeof HIDDEN]);
        }
      }
      if (keys.length) db.prepare(`UPDATE loops SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE project_id=?`).run(...keys.map((k) => given[k] as SQLInputValue), project);
      const after = find(db, project);
      // Sending what is already stored changes nothing, so it leaves no line to undo.
      if (JSON.stringify(before) === JSON.stringify(after)) return null;
      return record(db, { actor: c.get('actor'), via: c.get('via'), table: UNDO_TABLE, rowId: project, before, after });
    });
    if (changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', changeId);
    }
    return c.json(view(project));
  });
}
