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
import { teamLoad } from './team-load.ts';

/** One person as the screen shows it. */
export interface PersonView {
  id: string; template: string; name: string; jobLine: string; instructions: string;
  may: string; runs: string; runsArg: number | null;
  providerId: string | null; modelTier: string; modelId: string | null; effort: string; spendShare: number;
  count: number; working: boolean; sort: number;
  /** In the team's list only: the name of the team's checking loop this person looks around in. Absent for everybody else. */
  checkLoop?: string;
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

// A rule's two wordings are written with its people's names in them, so a rename changes them too. They go in the same
// undo line as the person, and are put back together.
type Wordings = Record<string, { label_plain: string; label_tech: string }>;

/**
 * The wording with `from` replaced by `to` where the rule names this person. Only the part after the last arrow names
 * people: it starts with the person's name, followed by nothing, their strength or the next person, and ends with
 * ", then " and the second person's name. A name that only begins the same way ("Adam", "Engineer 2") is left alone.
 */
function renamed(label: string, from: string, to: string, is: { person: boolean; then: boolean }): string {
  const arrow = label.lastIndexOf(' → ');
  if (arrow < 0) return label;
  let after = label.slice(arrow + 3);
  if (is.then && after.endsWith(`, then ${from}`)) after = after.slice(0, -from.length) + to;
  const rest = after.slice(from.length);
  if (is.person && after.startsWith(from) && (rest === '' || [' on ', ' (', ', then '].some((s) => rest.startsWith(s)))) after = to + rest;
  return label.slice(0, arrow + 3) + after;
}

/** The wordings of the project's rules that change with the rename, as they are and as they will read. */
function followingRules(db: DatabaseSync, project: string, id: string, from: string, to: string) {
  const was: Wordings = {}, next: Wordings = {};
  const rows = db.prepare('SELECT id, person_id, then_person_id, label_plain, label_tech FROM assign_rules WHERE project_id=?1 AND (person_id=?2 OR then_person_id=?2)')
    .all(project, id) as { id: string; person_id: string | null; then_person_id: string | null; label_plain: string; label_tech: string }[];
  for (const r of rows) {
    const is = { person: r.person_id === id, then: r.then_person_id === id };
    const after = { label_plain: renamed(r.label_plain, from, to, is), label_tech: renamed(r.label_tech, from, to, is) };
    if (after.label_plain === r.label_plain && after.label_tech === r.label_tech) continue;
    was[r.id] = { label_plain: r.label_plain, label_tech: r.label_tech };
    next[r.id] = after;
  }
  return { was, next };
}

function writeWordings(db: DatabaseSync, rules: Wordings): void {
  const put = db.prepare('UPDATE assign_rules SET label_plain=?, label_tech=? WHERE id=?');
  for (const [rule, r] of Object.entries(rules)) put.run(r.label_plain, r.label_tech, rule);
}

/** A person's undo, with the wordings in `rules` read and written beside the person's row. */
function withRules(person: Undoable): Undoable {
  return {
    topic: 'loops',
    // The recorded row says which rules to read; a missing person or rule reads as gone, so the Undo is refused.
    read(db, id, recorded) {
      const { rules: recordedRules, ...recordedPerson } = recorded as Row & { rules: Wordings };
      const row = person.read(db, id, recordedPerson);
      if (!row) return null;
      const rules: Row = {};
      for (const rule of Object.keys(recordedRules)) {
        const now = db.prepare('SELECT label_plain, label_tech FROM assign_rules WHERE id=?').get(rule) as Row | undefined;
        if (!now) return null;
        rules[rule] = { ...now };
      }
      return { ...row, rules };
    },
    write(db, id, row) {
      const { rules, ...rest } = row as Row & { rules: Wordings };
      person.write(db, id, rest);
      writeWordings(db, rules);
    },
  };
}
registerUndoable('people_renamed', withRules(personUndo));
registerUndoable('people_moved_renamed', withRules({ topic: 'loops', ...personInLoopUndo }));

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
function list(db: DatabaseSync, project: string): PersonView[] {
  const checks = new Map((db.prepare(`SELECT p.id, l.name FROM people p JOIN loops l ON l.id=p.loop_id
    WHERE p.project_id=? AND l.of_team=1 AND l.job='check'`).all(project) as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  return (db.prepare(`${SELECT} WHERE ${OF_TEAM} ORDER BY sort, rowid`).all(project) as Record<string, any>[]).map((r) => {
    const loop = checks.get(r.id);
    return loop === undefined ? view(r) : { ...view(r), checkLoop: loop };
  });
}

/** The people of one loop, as its row lists them. One with no loop belongs to the Build loop, whose id is the project's. */
const listOfLoop = (db: DatabaseSync, project: string, loop: string): PersonView[] =>
  (db.prepare(`${SELECT} WHERE project_id=?1 AND coalesce(loop_id, project_id)=?2 ORDER BY sort, rowid`).all(project, loop) as Record<string, any>[]).map(view);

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

export function peopleRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'> & Partial<Pick<EngineContext, 'now'>>): void {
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
    return c.json({ people: list(db, project), choices: { providers: providersOf(db, project) }, load: teamLoad(db, project, (ctx.now ?? Date.now)()) });
  });

  app.get('/api/project-loops/:id/people', (c) => {
    const id = c.req.param('id');
    const loop = db.prepare('SELECT project_id FROM loops WHERE id=?').get(id) as { project_id: string } | undefined;
    if (!loop) throw refusal(404, 'loop_gone');
    return c.json({ people: listOfLoop(db, loop.project_id, id), choices: { providers: providersOf(db, loop.project_id) } });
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
      const rules = next.name === before.name ? { was: {}, next: {} }
        : followingRules(db, before.project_id as string, id, before.name as string, next.name as string);
      writeWordings(db, rules.next);
      const follows = Object.keys(rules.next).length > 0;
      const table = `${moved ? 'people_moved' : 'people'}${follows ? '_renamed' : ''}`;
      const after = readPerson(db, id)!;
      const changeId = record(db, {
        ...by(c), table, rowId: id,
        before: follows ? { ...before, rules: rules.was } : before,
        after: follows ? { ...after, rules: rules.next } : after,
      });
      return { person: viewOf(db, id), changeId };
    });
  });
}
