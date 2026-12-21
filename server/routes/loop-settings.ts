// The loop settings routes (the 'loop' kind of shared/setup-schema.ts): read and change a loop's preset, goal, finish
// date, share of the week and pace. Built like server/routes/projects.ts: a change is checked with the schema, writes one
// undo line and tells the open screens; sending what is stored changes nothing and leaves no line. Undo puts back
// these eight columns only, never the loop's state or its reason, so undoing after a Stop does not start the loop again.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { words } from '../../shared/words.ts';
import { SETUP, isShown, validateChange } from '../../shared/setup-schema.ts';
import type { Option, SettingsChange } from '../../shared/setup-schema.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';

export interface LoopSettingsValues {
  preset_id: string | null; goal: string; finish_by: number | null; week_share: number;
  engineers_max: number; max_attempts: number; batch_merges: number; batch_age_s: number;
}
export interface LoopSettingsView { values: LoopSettingsValues; choices: { presets: Option[] } }

const NO_PROJECT = 'This project is not in VibMngr any more. Choose another one. Nothing was changed.';


/** What is said when the chosen goal hides the value that was sent. */
const HIDDEN: Record<string, string> = {
  finish_by: 'A finish date only applies when the loop goes fast. Nothing was changed.',
  week_share: 'A share of the week only applies when the loop goes steady. Nothing was changed.',
};

const FIELDS = ['preset_id', 'goal', 'finish_by', 'week_share', 'engineers_max', 'max_attempts', 'batch_merges', 'batch_age_s'] as const;

/** Its own undo table name: the loops table of server/routes/loops.ts undoes state, this one never does. */
const UNDO_TABLE = 'loop_settings';

const presets = (db: DatabaseSync): Option[] =>
  (db.prepare('SELECT id, name FROM presets ORDER BY builtin DESC, name, id').all() as { id: string; name: string }[]).map((p) => ({ value: p.id, label: p.name }));

/** The eight stored values of a project's loop, or null when it has no loop. */
function readSettings(db: DatabaseSync, project: string): Row | null {
  const row = db.prepare(`SELECT ${FIELDS.join(', ')} FROM loops WHERE project_id=?`).get(project) as Row | undefined;
  return row ? { ...row } : null;
}

function writeSettings(db: DatabaseSync, project: string, row: Row | null): void {
  if (row === null) return; // the loop itself is not made or removed here
  if (row.preset_id !== null && row.preset_id !== undefined && !db.prepare('SELECT 1 FROM presets WHERE id=?').get(row.preset_id as string)) {
    throw new HttpError(409, words('restore_team_gone').plain, { code: 'restore_team_gone', tech: words('restore_team_gone').tech });
  }
  try {
    db.prepare(`UPDATE loops SET ${FIELDS.map((f) => `${f}=?`).join(', ')} WHERE project_id=?`)
      .run(...FIELDS.map((f) => row[f] as SQLInputValue), project);
  } catch { throw new HttpError(409, words('restore_team_gone').plain, { code: 'restore_team_gone', tech: words('restore_team_gone').tech }); }
}
registerUndoable(UNDO_TABLE, { topic: 'loops', read: readSettings, write: writeSettings });

function find(db: DatabaseSync, project: string): Row {
  const row = readSettings(db, project);
  if (!row) throw new HttpError(404, NO_PROJECT);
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
    if (!result.ok) throw new HttpError(400, Object.values(result.errors)[0].plain);
    const given: SettingsChange = result.change;
    const changeId = transaction(db, () => {
      const before = find(db, project);
      const keys = Object.keys(given);
      // A value the chosen goal hides would be stored and never shown: refuse it. The stored value again is no change.
      const merged = { ...before, ...given };
      for (const f of SETUP.loop.fields) {
        if (Object.hasOwn(given, f.key) && given[f.key] !== before[f.key as string] && !isShown('loop', f, merged)) {
          throw new HttpError(400, HIDDEN[f.key] ?? 'This does not apply with the chosen goal. Nothing was changed.');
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
