// The loop settings routes (the 'loop' kind of shared/setup-schema.ts): read and change a loop's preset, goal, finish
// date, share of the week and pace. Built like server/routes/projects.ts: a change is checked with the schema, writes one
// undo line and tells the open screens; sending what is stored changes nothing and leaves no line. Undo puts back
// these ten columns, never the loop's state or its reason, so undoing after a Stop does not start the loop again.
// Choosing another preset also changes a finished project's people (server/engine/team.ts). That is still one line:
// its `team` holds each touched person before and after, so the same Undo takes the people back with the settings.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { Words } from '../../shared/api.ts';
import { SETUP, isShown, validateChange } from '../../shared/setup-schema.ts';
import type { Option, SettingsChange } from '../../shared/setup-schema.ts';
import { BUILTIN_PRESETS, presetPeopleLine } from '../../shared/presets.ts';
import { words } from '../../shared/words.ts';
import { record, registerUndoable, standingLines } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { DEFAULT_PRESET_ID, knownPeople, swapTeam } from '../engine/team.ts';
import type { Rested } from '../engine/team.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { personUndo } from './people.ts';

export interface LoopSettingsValues {
  preset_id: string | null; goal: string; finish_by: number | null; week_share: number;
  engineers_max: number; max_attempts: number; batch_merges: number; batch_age_s: number;
  stuck_failures: number | null; stuck_hours: number | null;
}
/** `note` is only in the answer to a change of preset that changed the people: who was added, rests or works again. */
export interface LoopSettingsView { values: LoopSettingsValues; choices: { presets: Option[] }; note?: Words }



/** The refusal for each value the chosen goal can hide. Only these two fields of the loop form have a `showIf`. */
const HIDDEN = { finish_by: 'loop_finish_hidden', week_share: 'loop_share_hidden' } as const;

const FIELDS = ['preset_id', 'goal', 'finish_by', 'week_share', 'engineers_max', 'max_attempts', 'batch_merges', 'batch_age_s', 'stuck_failures', 'stuck_hours'] as const;

/** Its own undo table name: the loops table of server/routes/loops.ts undoes state, this one never does. */
const UNDO_TABLE = 'loop_settings';

/** Where a built-in team stands in the list. The owner's own come after all of them. */
const place = (id: string): number => {
  const at = BUILTIN_PRESETS.findIndex((p) => p.id === id);
  return at < 0 ? BUILTIN_PRESETS.length : at;
};

/** The teams to choose from: the built-in ones in their own order, then the others by name. The usual one is marked. */
const presets = (db: DatabaseSync): Option[] =>
  (db.prepare('SELECT id, name, line, people FROM presets ORDER BY name, id').all() as { id: string; name: string; line: string | null; people: string | null }[])
    .sort((a, b) => place(a.id) - place(b.id))
    .map((p) => {
      const people = presetPeopleLine(knownPeople(p.people));
      const help = [(p.line ?? '').trim(), people ? `People: ${people}.` : ''].filter(Boolean).join(' ');
      return { value: p.id, label: p.name, ...(help ? { help } : {}), ...(p.id === DEFAULT_PRESET_ID ? { suggested: true as const } : {}) };
    });

/** The ten stored values of a project's Build loop, or null when it has no loop. Another loop's id names none. */
function readSettings(db: DatabaseSync, project: string): Row | null {
  const row = db.prepare(`SELECT ${FIELDS.join(', ')} FROM loops WHERE id=? AND id=project_id`).get(project) as Row | undefined;
  return row ? { ...row } : null;
}

/** People by id, each as their whole stored row, or null when the person is not there. */
type Team = Record<string, Row | null>;

/** `recorded` is the undo line's team, so each person is read in the shape the line holds. */
const readTeam = (db: DatabaseSync, ids: string[], recorded?: Team): Team => Object.fromEntries(ids.map((id) => [id, personUndo.read(db, id, recorded?.[id])]));

const wholeTeam = (db: DatabaseSync, project: string): Team =>
  readTeam(db, (db.prepare('SELECT id FROM people WHERE project_id=? ORDER BY sort, rowid').all(project) as { id: string }[]).map((p) => p.id));

/** What a change of preset did to the people, from each touched person before and after; undefined when nothing to tell. */
function swapNote(before: Team, after: Team): Words | undefined {
  const added: unknown[] = [], resting: unknown[] = [], back: unknown[] = [], counts: unknown[] = [];
  for (const [id, now] of Object.entries(after)) {
    const was = before[id];
    const who = [id, now!.name];
    if (!was) added.push(who);
    else if (was.working !== now!.working) (now!.working ? back : resting).push(who);
    else if (was.count !== now!.count) counts.push([...who, now!.count, was.count]);
  }
  if (![added, resting, back, counts].some((l) => l.length)) return undefined; // a person may only have moved to another loop
  return words('loop_team_swapped', {
    added: JSON.stringify(added), resting: JSON.stringify(resting), back: JSON.stringify(back), counts: JSON.stringify(counts),
  });
}

/** What Undo compares with a recorded line: the settings, and the same people when the line has people. */
function readRecorded(db: DatabaseSync, project: string, recorded?: Row | null): Row | null {
  const row = readSettings(db, project);
  if (!row || !recorded?.team) return row;
  return { ...row, team: readTeam(db, Object.keys(recorded.team as Team), recorded.team as Team) };
}

/**
 * The people whom the newest standing change of preset naming them put to rest (working before it, resting after it),
 * from the project's undo lines.
 */
function restedPeople(db: DatabaseSync, project: string): Map<string, Rested> {
  const seen = new Set<string>();
  const rested = new Map<string, Rested>();
  for (const line of standingLines(db, UNDO_TABLE, project)) {
    const before = JSON.parse(line.before!) as Row, after = JSON.parse(line.after!) as Row;
    for (const [id, person] of Object.entries((after.team ?? {}) as Team)) {
      if (seen.has(id)) continue;
      seen.add(id);
      if ((before.team as Team)[id]?.working === 1 && person?.working === 0) {
        rested.set(id, { count: person.count as number, presetId: before.preset_id as string | null });
      }
    }
  }
  return rested;
}

function writeSettings(db: DatabaseSync, project: string, row: Row | null): void {
  if (row === null) return; // the loop itself is not made or removed here
  if (row.preset_id !== null && row.preset_id !== undefined && !db.prepare('SELECT 1 FROM presets WHERE id=?').get(row.preset_id as string)) {
    throw refusal(409, 'restore_team_gone');
  }
  try {
    db.prepare(`UPDATE loops SET ${FIELDS.map((f) => `${f}=?`).join(', ')} WHERE id=?`)
      .run(...FIELDS.map((f) => row[f] as SQLInputValue), project);
  } catch { throw refusal(409, 'restore_team_gone'); }
  // Undo runs in one transaction, so a person who cannot be taken away leaves the settings as they were too.
  for (const [id, person] of Object.entries((row.team ?? {}) as Team)) personUndo.write(db, id, person);
}
registerUndoable(UNDO_TABLE, { topic: 'loops', read: readRecorded, write: writeSettings });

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
    const teamBefore: Team = {};
    const teamAfter: Team = {};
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
      if (keys.length) db.prepare(`UPDATE loops SET ${keys.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...keys.map((k) => given[k] as SQLInputValue), project);
      if (Object.hasOwn(given, 'preset_id') && given.preset_id !== before.preset_id) {
        const was = wholeTeam(db, project);
        swapTeam(db, project, before.preset_id as string | null, given.preset_id as string | null, !Object.hasOwn(given, 'engineers_max'),
          restedPeople(db, project));
        for (const [id, person] of Object.entries(wholeTeam(db, project))) {
          if (JSON.stringify(person) === JSON.stringify(was[id] ?? null)) continue;
          teamBefore[id] = was[id] ?? null;
          teamAfter[id] = person;
        }
      }
      const after = find(db, project);
      // Sending what is already stored changes nothing, so it leaves no line to undo.
      if (JSON.stringify(before) === JSON.stringify(after)) return null;
      const touched = Object.keys(teamAfter).length > 0;
      return record(db, {
        actor: c.get('actor'), via: c.get('via'), table: UNDO_TABLE, rowId: project,
        before: touched ? { ...before, team: teamBefore } : before,
        after: touched ? { ...after, team: teamAfter } : after,
      });
    });
    if (changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', changeId);
    }
    const note = swapNote(teamBefore, teamAfter);
    return c.json({ ...view(project), ...(note ? { note } : {}) });
  });
}
