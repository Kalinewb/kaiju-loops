// "People" on the Loop page (docs/design/screens.md): the team of a loop. Nothing is deleted: a person who is not
// `working` rests. Every change is one line in the undo log, so one Undo takes it back, and the open screens are told.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { words } from '../../shared/words.ts';
import { defaultsOf, validateChange } from '../../shared/setup-schema.ts';
import type { Option, Problem, SettingsChange } from '../../shared/setup-schema.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';

/** One person as the screen shows it. */
export interface PersonView {
  id: string; template: string; name: string; jobLine: string; instructions: string;
  may: string; runs: string; runsArg: number | null;
  providerId: string | null; modelTier: string; modelId: string | null; effort: string; spendShare: number;
  count: number; working: boolean; sort: number;
}

const NO_PERSON = 'This person is not there any more. Nothing was changed.';
const NO_PROJECT = 'This project is not in VibMngr any more. Choose another one. Nothing was changed.';
const IN_USE = 'This person already has tasks, rules or past work, so they cannot be taken away. Nothing was changed.';

/** The keys of the schema and the columns they are stored in. */
const COLUMN_OF: Record<string, string> = {
  template: 'template', job_line: 'job_line', instructions: 'instructions', name: 'name', count: 'count', may: 'may', runs: 'runs',
  runs_arg: 'runs_arg', working: 'working', model_tier: 'model_tier', provider_id: 'provider_id', model_id: 'model_id',
  effort: 'effort', spend_share: 'spend_share',
};
const COLUMNS = ['project_id', 'sort', ...Object.values(COLUMN_OF)];

const readPerson = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM people WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

const inUse = (db: DatabaseSync, id: string): boolean =>
  !!db.prepare('SELECT 1 FROM tasks WHERE assignee_person_id=?').get(id)
  || !!db.prepare('SELECT 1 FROM assign_rules WHERE person_id=? OR then_person_id=?').get(id, id)
  // attempts and model runs keep who did them only while the person exists (ON DELETE SET NULL would blank it)
  || !!db.prepare('SELECT 1 FROM attempts WHERE person_id=?').get(id)
  || !!db.prepare('SELECT 1 FROM model_runs WHERE person_id=?').get(id);

registerUndoable('people', {
  topic: 'loops',
  read: readPerson,
  write(db, id, row) {
    if (row === null) {
      if (inUse(db, id)) throw new HttpError(409, IN_USE);
      db.prepare('DELETE FROM people WHERE id=?').run(id);
      return;
    }
    const values = COLUMNS.map((c) => row[c] as SQLInputValue);
    try {
      if (readPerson(db, id)) db.prepare(`UPDATE people SET ${COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
      else db.prepare(`INSERT INTO people (id, ${COLUMNS.join(', ')}) VALUES (?,${COLUMNS.map(() => '?').join(',')})`).run(id, ...values);
    } catch { throw new HttpError(409, words('restore_need_gone').plain, { code: 'restore_need_gone', tech: words('restore_need_gone').tech }); }
  },
});

function projectOf(db: DatabaseSync, named: string): string {
  const row = db.prepare('SELECT id FROM projects WHERE id=? OR key=? ORDER BY id=? DESC').get(named, named, named) as { id: string } | undefined;
  if (!row) throw new HttpError(404, NO_PROJECT);
  return row.id;
}

const providersOf = (db: DatabaseSync): Option[] =>
  (db.prepare('SELECT id, name FROM providers ORDER BY created_at, rowid').all() as { id: string; name: string }[]).map((p) => ({ value: p.id, label: p.name }));

const view = (r: Record<string, any>): PersonView => ({
  id: r.id, template: r.template, name: r.name, jobLine: r.job_line, instructions: r.instructions, may: r.may, runs: r.runs, runsArg: r.runs_arg,
  providerId: r.provider_id, modelTier: r.model_tier, modelId: r.model_id, effort: r.effort, spendShare: r.spend_share,
  count: r.count, working: r.working === 1, sort: r.sort,
});
const SELECT = 'SELECT id, sort, template, name, job_line, instructions, may, runs, runs_arg, provider_id, model_tier, model_id, effort, spend_share, count, working FROM people';
const viewOf = (db: DatabaseSync, id: string): PersonView => view(db.prepare(`${SELECT} WHERE id=?`).get(id) as Record<string, any>);
const list = (db: DatabaseSync, project: string): PersonView[] =>
  (db.prepare(`${SELECT} WHERE project_id=? ORDER BY sort, rowid`).all(project) as Record<string, any>[]).map(view);

/** The checked change, or a 400 that says what the schema says. */
function checked(db: DatabaseSync, body: Record<string, unknown>): SettingsChange {
  const result = validateChange('person', body, { choices: { providers: providersOf(db) } });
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

  app.get('/api/projects/:project/people', (c) =>
    c.json({ people: list(db, projectOf(db, c.req.param('project'))), choices: { providers: providersOf(db) } }));

  app.post('/api/projects/:project/people', async (c) => {
    const body = await jsonObject(c);
    const project = projectOf(db, c.req.param('project'));
    const given = checked(db, body);
    // What is not sent starts from the schema's defaults; the whole person is checked again so a missing name is refused.
    const full = { ...defaultsOf('person'), ...given };
    const whole = validateChange('person', full, { choices: { providers: providersOf(db) } });
    if (!whole.ok) refused(whole.errors);
    const id = randomUUID();
    return change(c, () => {
      const { n } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS n FROM people WHERE project_id=?').get(project) as { n: number };
      const keys = Object.keys(COLUMN_OF);
      db.prepare(`INSERT INTO people (id, project_id, sort, ${keys.map((k) => COLUMN_OF[k]).join(', ')}) VALUES (?,?,?,${keys.map(() => '?').join(',')})`)
        .run(id, project, n, ...keys.map((k) => stored(k, whole.change[k])));
      const changeId = record(db, { ...by(c), table: 'people', rowId: id, before: null, after: readPerson(db, id) });
      return { person: viewOf(db, id), changeId };
    }, 201);
  });

  app.patch('/api/people/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    if (!readPerson(db, id)) throw new HttpError(404, NO_PERSON);
    const given = checked(db, body);
    return change(c, () => {
      const before = readPerson(db, id);
      if (!before) throw new HttpError(404, NO_PERSON);
      const next: Row = { ...before };
      for (const [k, v] of Object.entries(given)) next[COLUMN_OF[k]] = stored(k, v);
      // Sending what is already stored changes nothing, so it leaves no line to undo.
      if (COLUMNS.every((k) => next[k] === before[k])) return { person: viewOf(db, id), changeId: null };
      db.prepare(`UPDATE people SET ${COLUMNS.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...COLUMNS.map((k) => next[k] as SQLInputValue), id);
      const changeId = record(db, { ...by(c), table: 'people', rowId: id, before, after: readPerson(db, id) });
      return { person: viewOf(db, id), changeId };
    });
  });
}
