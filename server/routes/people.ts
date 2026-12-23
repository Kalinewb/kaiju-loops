// "People" on the Loop page (docs/design/screens.md): the team of a loop. Nothing is deleted: a person who is not
// `working` rests. Every change is one line in the undo log, so one Undo takes it back, and the open screens are told.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { PERSON_TEMPLATES } from '../../shared/presets.ts';
import { defaultsOf, validateChange } from '../../shared/setup-schema.ts';
import type { Option, Problem, SettingsChange } from '../../shared/setup-schema.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row, Undoable } from '../changes.ts';
import { transaction } from '../db.ts';
import { readSampleMarker } from '../engine/sample-projects.ts';
import { insertPerson, OF_TEAM, placePerson } from '../engine/team.ts';
import type { PersonRow, StoredRule } from '../engine/team.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { projectOf } from './project-of.ts';

/** One person as the screen shows it. */
export interface PersonView {
  id: string; template: string; name: string; jobLine: string; instructions: string;
  may: string; runs: string; runsArg: number | null;
  providerId: string | null; modelTier: string; modelId: string | null; effort: string; spendShare: number;
  count: number; working: boolean; sort: number;
}


/** The keys of the schema and the columns they are stored in. */
const COLUMN_OF: Record<string, string> = {
  template: 'template', job_line: 'job_line', instructions: 'instructions', name: 'name', count: 'count', may: 'may',
  working: 'working', model_tier: 'model_tier', provider_id: 'provider_id', model_id: 'model_id',
  effort: 'effort', spend_share: 'spend_share',
};
// `runs` and `runs_arg` are stored but are no settings: they come with the ready-made job (scheduleOf).
const COLUMNS = ['project_id', 'loop_id', 'sort', ...Object.values(COLUMN_OF), 'runs', 'runs_arg'];

/**
 * How this job gets work, as stored with the person: the lead and the product manager are asked by it, and somebody who
 * only looks around joins the checking loop for it (engine/team.ts). A job of the owner's own looks daily.
 */
function scheduleOf(template: string): { runs: string; runs_arg: number | null } {
  const t = Object.hasOwn(PERSON_TEMPLATES, template) ? PERSON_TEMPLATES[template] : undefined;
  return { runs: t?.runs ?? 'daily', runs_arg: t?.runs_arg ?? null };
}

/** A change of one of these settings can put a person in another loop. */
const PLACING = ['template', 'may', 'working'];

/** The person's stored row. An undo line recorded before `loop_id` was part of it is read in that same shape, so it still undoes. */
const readPerson = (db: DatabaseSync, id: string, recorded?: Row | null): Row | null => {
  const cols = recorded && !('loop_id' in recorded) ? COLUMNS.filter((c) => c !== 'loop_id') : COLUMNS;
  const row = db.prepare(`SELECT ${cols.join(', ')} FROM people WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

/** Does a task, a rule or past work name the person? Such a person is never deleted. */
export const inUse = (db: DatabaseSync, id: string): boolean =>
  !!db.prepare('SELECT 1 FROM tasks WHERE assignee_person_id=?').get(id)
  || !!db.prepare('SELECT 1 FROM assign_rules WHERE person_id=? OR then_person_id=?').get(id, id)
  // attempts and model runs keep who did them only while the person exists (ON DELETE SET NULL would blank it)
  || !!db.prepare('SELECT 1 FROM attempts WHERE person_id=?').get(id)
  || !!db.prepare('SELECT 1 FROM model_runs WHERE person_id=?').get(id);

/** Puts a person's row back, or takes the person away. `moves` also puts somebody who is still there back in the row's loop. */
function writePerson(db: DatabaseSync, id: string, row: Row | null, moves: boolean): void {
  if (row === null) {
    if (inUse(db, id)) throw refusal(409, 'refusal_person_in_use');
    db.prepare('DELETE FROM people WHERE id=?').run(id);
    return;
  }
  if (row.loop_id != null && !db.prepare('SELECT 1 FROM loops WHERE id=?').get(row.loop_id as string)) throw refusal(409, 'restore_need_gone');
  const there = readPerson(db, id) !== null;
  // A line recorded before `loop_id` was stored has no such key: it is left as it is, or empty for a new row.
  const cols = COLUMNS.filter((c) => c in row && (c !== 'loop_id' || moves || !there));
  const values = cols.map((c) => row[c] as SQLInputValue);
  try {
    if (there) db.prepare(`UPDATE people SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
    else db.prepare(`INSERT INTO people (id, ${cols.join(', ')}) VALUES (?,${cols.map(() => '?').join(',')})`).run(id, ...values);
  } catch { throw refusal(409, 'restore_need_gone'); }
}

/**
 * How Undo reads and writes one person; a preset change takes its people back with it too. Which loop they are in now is no
 * reason to refuse, and they stay in it, unless what is put back belongs elsewhere: a line from before people without a
 * schedule moved can make somebody look around again, or give back another schedule, and then they join the checking loop
 * for it (placePerson). A person who is brought back returns to the loop they were in.
 */
export const personUndo: Undoable = {
  topic: 'loops',
  read(db, id, recorded) {
    const row = readPerson(db, id, recorded);
    if (row && recorded && 'loop_id' in recorded) row.loop_id = recorded.loop_id;
    return row;
  },
  write(db, id, row) {
    const was = readPerson(db, id) as StoredRule | null;
    writePerson(db, id, row, false);
    if (row) placePerson(db, id, was);
  },
};
registerUndoable('people', personUndo);

/** The same for a change of a loop, which does move people: the loop they are in is compared and put back with the rest. */
export const personInLoopUndo: Pick<Undoable, 'read' | 'write'> = {
  read: readPerson,
  write: (db, id, row) => writePerson(db, id, row, true),
};
/** A change of a person that also moved them to the loop their work belongs to: Undo moves them back. */
registerUndoable('people_moved', { topic: 'loops', ...personInLoopUndo });

/** Whether the provider's stored model list names exactly this model. No provider, and a list that cannot be read, name nothing. */
function namesModel(db: DatabaseSync, providerId: unknown, model: unknown): boolean {
  const row = db.prepare('SELECT models FROM providers WHERE id=?').get(providerId as SQLInputValue) as { models: string } | undefined;
  if (!row) return false;
  try {
    const list = JSON.parse(row.models) as unknown;
    return Array.isArray(list) && list.some((m) => (m as { id?: unknown } | null)?.id === model);
  } catch { return false; }
}

/** The providers a person of this project can be given. No machine can run a sample provider, so only sample projects offer it. */
function providersOf(db: DatabaseSync, project: string): Option[] {
  const marker = readSampleMarker(db);
  const hidden = new Set(marker && !marker.projects.includes(project) ? marker.providers : []);
  return (db.prepare('SELECT id, name FROM providers ORDER BY created_at, rowid').all() as { id: string; name: string }[])
    .filter((p) => !hidden.has(p.id)).map((p) => ({ value: p.id, label: p.name }));
}

const view = (r: Record<string, any>): PersonView => ({
  id: r.id, template: r.template, name: r.name, jobLine: r.job_line, instructions: r.instructions, may: r.may, runs: r.runs, runsArg: r.runs_arg,
  providerId: r.provider_id, modelTier: r.model_tier, modelId: r.model_id, effort: r.effort, spendShare: r.spend_share,
  count: r.count, working: r.working === 1, sort: r.sort,
});
const SELECT = 'SELECT id, sort, template, name, job_line, instructions, may, runs, runs_arg, provider_id, model_tier, model_id, effort, spend_share, count, working FROM people';
const viewOf = (db: DatabaseSync, id: string): PersonView => view(db.prepare(`${SELECT} WHERE id=?`).get(id) as Record<string, any>);
/** The project's team, the Build loop's people and those of its own checking loops. Another loop's people are listed with that loop. */
const list = (db: DatabaseSync, project: string): PersonView[] =>
  (db.prepare(`${SELECT} WHERE ${OF_TEAM} ORDER BY sort, rowid`).all(project) as Record<string, any>[]).map(view);

/** The checked change, or a 400 that says what the schema says. */
function checked(db: DatabaseSync, project: string, body: Record<string, unknown>): SettingsChange {
  const result = validateChange('person', body, { choices: { providers: providersOf(db, project) } });
  if (!result.ok) return refused(result.errors);
  return result.change;
}
function refused(errors: Record<string, Problem>): never {
  const [field, problem] = Object.entries(errors)[0];
  throw new HttpError(400, problem.plain, { field, code: problem.code, tech: problem.tech });
}

const stored = (key: string, v: unknown): SQLInputValue => (key === 'working' ? (v ? 1 : 0) : (v as SQLInputValue));

export function peopleRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  function change(c: Context<Env>, work: () => { person: PersonView; changeId: string | null }, status: 200 | 201 = 200) {
    const { person, changeId } = transaction(db, work);
    if (changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', changeId);
    }
    return c.json(person, status);
  }

  app.get('/api/projects/:project/people', (c) => {
    const project = projectOf(db, c.req.param('project'));
    return c.json({ people: list(db, project), choices: { providers: providersOf(db, project) } });
  });

  app.post('/api/projects/:project/people', async (c) => {
    const body = await jsonObject(c);
    const project = projectOf(db, c.req.param('project'));
    const given = checked(db, project, body);
    // What is not sent starts from the schema's defaults; the whole person is checked again so a missing name is refused.
    const full = { ...defaultsOf('person'), ...given };
    const whole = validateChange('person', full, { choices: { providers: providersOf(db, project) } });
    if (!whole.ok) refused(whole.errors);
    return change(c, () => {
      const row = Object.fromEntries(Object.keys(COLUMN_OF).map((k) => [COLUMN_OF[k], stored(k, whole.change[k])])) as unknown as PersonRow;
      const id = insertPerson(db, project, { ...row, ...scheduleOf(row.template) });
      placePerson(db, id);
      const changeId = record(db, { ...by(c), table: 'people', rowId: id, before: null, after: readPerson(db, id) });
      return { person: viewOf(db, id), changeId };
    }, 201);
  });

  app.patch('/api/people/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    const person = readPerson(db, id);
    if (!person) throw refusal(404, 'refusal_person_gone');
    const given = checked(db, person.project_id as string, body);
    return change(c, () => {
      const before = readPerson(db, id);
      if (!before) throw refusal(404, 'refusal_person_gone');
      const next: Row = { ...before };
      for (const [k, v] of Object.entries(given)) next[COLUMN_OF[k]] = stored(k, v);
      // Another ready-made job brings its own way to get work: somebody who becomes the lead is asked as the lead is.
      if (next.template !== before.template && Object.hasOwn(PERSON_TEMPLATES, next.template as string)) Object.assign(next, scheduleOf(next.template as string));
      // An exact model belongs to the provider it was chosen for: another provider is not asked for it unless it lists it.
      if (next.provider_id !== before.provider_id && !('model_id' in given) && !namesModel(db, next.provider_id, next.model_id)) next.model_id = null;
      // Sending what is already stored changes nothing, so it leaves no line to undo.
      if (COLUMNS.every((k) => next[k] === before[k])) return { person: viewOf(db, id), changeId: null };
      db.prepare(`UPDATE people SET ${COLUMNS.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...COLUMNS.map((k) => next[k] as SQLInputValue), id);
      const moved = PLACING.some((k) => k in given) && placePerson(db, id, before as unknown as StoredRule);
      const changeId = record(db, { ...by(c), table: moved ? 'people_moved' : 'people', rowId: id, before, after: readPerson(db, id) });
      return { person: viewOf(db, id), changeId };
    });
  });
}
