// "Who gets what" routes (docs/design/screens.md): a project's assignment rules, tried in order, first match wins.
// Every change is one line in the undo log, so one Undo takes it back, and the open screens are told.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { PEOPLE_RULES_REFUSAL_CODES, words } from '../../shared/words.ts';
import type { Words } from '../../shared/api.ts';
import type { AssignMatch } from '../../shared/assign.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';

/** One rule as the screen shows it: the people come with their names. */
export interface RuleView {
  id: string; sort: number; match: AssignMatch;
  personId: string | null; person: string | null;
  tier: string | null;
  thenPersonId: string | null; thenPerson: string | null;
  labelTech: string; labelPlain: string;
}
export interface RuleChanged { changeId: string | null; note: { code: string } & Words }

const WORDING = 'Write the rule in both ways: a short technical line and a plain sentence. Nothing was changed.';
const OTHER_PROJECT = 'That person does not work on this project. Choose someone from this project. Nothing was changed.';
const TIERS = ['small', 'standard', 'strong'];
const SIZES = ['S', 'M', 'L'];

const note = (code: string, tech: string, plain: string) => ({ code, tech, plain });

const COLUMNS = ['project_id', 'sort', 'match', 'person_id', 'tier', 'then_person_id', 'label_tech', 'label_plain'];
const readRule = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM assign_rules WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};

registerUndoable('assign_rules', {
  topic: 'loops',
  read: readRule,
  write(db, id, row) {
    if (row === null) { db.prepare('DELETE FROM assign_rules WHERE id=?').run(id); return; }
    const values = COLUMNS.map((c) => row[c] as SQLInputValue);
    try {
      if (readRule(db, id)) db.prepare(`UPDATE assign_rules SET ${COLUMNS.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
      else db.prepare(`INSERT INTO assign_rules (id, ${COLUMNS.join(', ')}) VALUES (?,${COLUMNS.map(() => '?').join(',')})`).run(id, ...values);
    } catch { throw new HttpError(409, words('restore_person_gone').plain, { code: 'restore_person_gone', tech: words('restore_person_gone').tech }); }
  },
});

// A move renumbers several rules, and one Undo puts all of them back: the row is { rule id: sort }.
function readOrder(db: DatabaseSync, ids: string): Row | null {
  const out: Row = {};
  for (const id of ids.split(',')) {
    const r = db.prepare('SELECT sort FROM assign_rules WHERE id=?').get(id) as { sort: number } | undefined;
    if (!r) return null;
    out[id] = r.sort;
  }
  return out;
}
registerUndoable('assign_rule_order', {
  topic: 'loops',
  read: readOrder,
  write(db, _ids, row) {
    const put = db.prepare('UPDATE assign_rules SET sort=? WHERE id=?');
    for (const [id, sort] of Object.entries(row!)) put.run(Number(sort), id);
  },
});

function refusal(status: number, code: (typeof PEOPLE_RULES_REFUSAL_CODES)[number]): HttpError {
  const w = words(code);
  return new HttpError(status, w.plain, { code, tech: w.tech });
}

function projectOf(db: DatabaseSync, named: string): string {
  const row = db.prepare('SELECT id FROM projects WHERE id=? OR key=? ORDER BY id=? DESC').get(named, named, named) as { id: string } | undefined;
  if (!row) throw refusal(404, 'refusal_project_gone');
  return row.id;
}

function list(db: DatabaseSync, project: string): RuleView[] {
  const rows = db.prepare(`SELECT r.id, r.sort, r.match, r.person_id, p.name AS person, r.tier, r.then_person_id, q.name AS then_person, r.label_tech, r.label_plain
    FROM assign_rules r LEFT JOIN people p ON p.id=r.person_id LEFT JOIN people q ON q.id=r.then_person_id
    WHERE r.project_id=? ORDER BY r.sort, r.rowid`).all(project) as unknown as Record<string, any>[];
  return rows.map((r) => ({
    id: r.id, sort: r.sort, match: JSON.parse(r.match) as AssignMatch, personId: r.person_id, person: r.person, tier: r.tier,
    thenPersonId: r.then_person_id, thenPerson: r.then_person, labelTech: r.label_tech, labelPlain: r.label_plain,
  }));
}

function parseMatch(v: unknown): AssignMatch {
  const bad = () => new HttpError(400, 'The "match" must be an object that may hold area, kind, failedMin, size and words. Nothing was changed.');
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw bad();
  const m = v as Record<string, unknown>, out: AssignMatch = {};
  for (const [k, x] of Object.entries(m)) {
    if ((k === 'area' || k === 'kind') && typeof x === 'string' && x.trim()) out[k] = x.trim();
    else if (k === 'failedMin' && Number.isInteger(x) && (x as number) >= 0) out.failedMin = x as number;
    else if (k === 'size' && typeof x === 'string' && SIZES.includes(x)) out.size = x as AssignMatch['size'];
    else if (k === 'words' && Array.isArray(x) && x.every((w) => typeof w === 'string' && w.trim())) out.words = x.map((w: string) => w.trim());
    else throw bad();
  }
  return out;
}

function wording(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new HttpError(400, WORDING);
  return s;
}

function person(db: DatabaseSync, project: string, v: unknown, required: boolean): string | null {
  if (v === null || v === undefined || v === '') {
    if (required) throw new HttpError(400, 'Choose who gets the task. Nothing was changed.');
    return null;
  }
  if (typeof v !== 'string' || !db.prepare('SELECT 1 FROM people WHERE id=? AND project_id=?').get(v, project)) throw new HttpError(400, OTHER_PROJECT);
  return v;
}

function tier(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || !TIERS.includes(v)) throw new HttpError(400, 'The model level must be small, standard or strong. Nothing was changed.');
  return v;
}

export function ruleRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  function change<T extends RuleChanged>(c: Context<Env>, work: () => T, status: 200 | 201 = 200) {
    const done = transaction(db, work);
    if (done.changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done, status);
  }

  const existing = (id: string) => {
    const r = db.prepare('SELECT project_id FROM assign_rules WHERE id=?').get(id) as { project_id: string } | undefined;
    if (!r) throw refusal(404, 'refusal_rule_gone');
    return r.project_id;
  };

  app.get('/api/projects/:project/rules', (c) => c.json({ rules: list(db, projectOf(db, c.req.param('project'))) }));

  app.post('/api/projects/:project/rules', async (c) => {
    const body = await jsonObject(c);
    const project = projectOf(db, c.req.param('project'));
    const match = parseMatch(body.match ?? {});
    const personId = person(db, project, body.personId, true);
    const thenId = person(db, project, body.thenPersonId, false);
    const tierV = tier(body.tier);
    const labelTech = wording(body.labelTech), labelPlain = wording(body.labelPlain);
    const id = randomUUID();
    return change(c, () => {
      const { n } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS n FROM assign_rules WHERE project_id=?').get(project) as { n: number };
      db.prepare('INSERT INTO assign_rules (id, project_id, sort, match, person_id, tier, then_person_id, label_tech, label_plain) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, project, n, JSON.stringify(match), personId, tierV, thenId, labelTech, labelPlain);
      const changeId = record(db, { ...by(c), table: 'assign_rules', rowId: id, before: null, after: readRule(db, id) });
      return { id, changeId, note: note('rule_added', `rule ${id} added at ${n}`, 'Rule added at the end of the list.') };
    }, 201);
  });

  app.patch('/api/rules/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    return change(c, () => {
      const project = existing(id);
      const before = readRule(db, id)!;
      const next: Row = { ...before };
      if ('match' in body) next.match = JSON.stringify(parseMatch(body.match));
      if ('personId' in body) next.person_id = person(db, project, body.personId, true);
      if ('tier' in body) next.tier = tier(body.tier);
      if ('thenPersonId' in body) next.then_person_id = person(db, project, body.thenPersonId, false);
      if ('labelTech' in body) next.label_tech = wording(body.labelTech);
      if ('labelPlain' in body) next.label_plain = wording(body.labelPlain);
      if (COLUMNS.every((k) => next[k] === before[k])) return { changeId: null, note: note('rule_same', `rule ${id} already looks like that`, 'The rule already looks like that.') };
      db.prepare(`UPDATE assign_rules SET ${COLUMNS.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...COLUMNS.map((k) => next[k] as SQLInputValue), id);
      const changeId = record(db, { ...by(c), table: 'assign_rules', rowId: id, before, after: readRule(db, id) });
      return { changeId, note: note('rule_changed', `rule ${id} changed`, 'Rule changed.') };
    });
  });

  // `to` is the place in the list, counted from 1. First match wins, so the place is the meaning.
  app.post('/api/rules/:id/move', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    return change(c, () => {
      const project = existing(id);
      const order = list(db, project).map((r) => ({ id: r.id, sort: r.sort }));
      const to = body.to;
      if (!Number.isInteger(to) || to < 1 || to > order.length) throw new HttpError(400, `Send "to" as a place in the list, from 1 to ${order.length}. Nothing was changed.`);
      const at = order.findIndex((r) => r.id === id);
      if (at === to - 1) return { changeId: null, note: note('rule_at_place', `rule ${id} is already at ${to}`, 'This rule is already there.') };
      const ids = order.map((r) => r.id);
      ids.splice(at, 1);
      ids.splice(to - 1, 0, id);
      // Numbering them all again also sorts out rules that shared a place.
      const moved = ids.map((rid, i) => ({ rid, sort: i + 1 })).filter((m) => order.find((r) => r.id === m.rid)!.sort !== m.sort);
      const rowId = moved.map((m) => m.rid).join(',');
      const before = readOrder(db, rowId)!;
      const put = db.prepare('UPDATE assign_rules SET sort=? WHERE id=?');
      for (const m of moved) put.run(m.sort, m.rid);
      const changeId = record(db, { ...by(c), table: 'assign_rule_order', rowId, before, after: readOrder(db, rowId) });
      return { changeId, note: note('rule_moved', `rule ${id} moved to ${to}`, `Rule moved to place ${to}.`) };
    });
  });

  app.delete('/api/rules/:id', (c) => {
    const id = c.req.param('id');
    return change(c, () => {
      existing(id);
      const before = readRule(db, id)!;
      db.prepare('DELETE FROM assign_rules WHERE id=?').run(id);
      const changeId = record(db, { ...by(c), table: 'assign_rules', rowId: id, before, after: null });
      return { changeId, note: note('rule_removed', `rule ${id} removed`, 'Rule removed.') };
    });
  });
}
