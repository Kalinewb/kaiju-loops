// The items of a project's plan (docs/PRODUCT.md, "From idea to a working app"): what the app has ('part'), the
// sentences that must stay true ('promise') and what is left out ('not_included').
//
// ONLY THE OWNER DROPS AN ITEM, AND ONLY THE OWNER CHANGES WHAT ONE SAYS. Only a route called by the owner (a login, or
// a full access token) can set 'dropped' or change a text: server/routes/plan-items.ts. Nothing in this file does
// either, so no AI role can: the engine's way in for a drop, suggestDrop, stores why an agent thinks an item should go
// and leaves its state alone. Undo is no way round it: taking back or redoing a change of state ('plan_item_state') or
// of a text ('plan_item_edit') needs the owner's level too, and so does taking items out of the plan or putting them
// back ('plan_item_adds'), except for the one item that whoever asks added. So does taking back or redoing a suggestion
// ('plan_item_suggestion'): taking one back is the same decision as the route that keeps the item.
//
// Every change is one line in the undo log. Each row shape holds only what its change wrote, so undoing one thing never
// takes back a newer, unrelated one. The text is typed by a person or written by a model: it is data, never markup.
//
// The engine depends on no route, so what both need lives here, the count of the tasks linked to an item too.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { PLAN_ITEMS_OPEN_MAX, PLAN_ITEM_TEXT_MAX } from '../../shared/plan.ts';
import type { NewPlanItem, PlanItemKind } from '../../shared/plan.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import { refusal } from '../http/refusal.ts';
import type { EngineContext } from './context.ts';

type Ctx = Pick<EngineContext, 'db' | 'publish' | 'now'>;

const KINDS: readonly string[] = ['part', 'promise', 'not_included'] satisfies PlanItemKind[];

// ---------- checking what is sent ----------

/** Text as one line: every run of spaces and line breaks becomes one space. Empty for anything that is not text. */
const oneLine = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

export function itemText(v: unknown): string {
  const text = oneLine(v);
  if (!text) throw refusal(400, 'plan_item_no_text');
  // Counted as characters, so that one sign outside the basic set is not counted twice.
  if ([...text].length > PLAN_ITEM_TEXT_MAX) throw refusal(400, 'plan_item_text_long', { limit: PLAN_ITEM_TEXT_MAX });
  return text;
}

function itemKind(v: unknown): PlanItemKind {
  if (typeof v !== 'string' || !KINDS.includes(v)) throw refusal(400, 'plan_item_bad_kind');
  return v as PlanItemKind;
}

export function itemSlice(kind: PlanItemKind, v: unknown): number | null {
  if (v === undefined || v === null) {
    if (kind === 'part') throw refusal(400, 'plan_item_bad_slice');
    return null;
  }
  if (kind === 'not_included' || !Number.isSafeInteger(v) || (v as number) < 1) throw refusal(400, 'plan_item_bad_slice');
  return v as number;
}

/** Refuses when `more` further open items would take the project past its limit. */
export function roomFor(db: DatabaseSync, projectId: string, more: number): void {
  const { n } = db.prepare("SELECT count(*) AS n FROM plan_items WHERE project_id=? AND state='open'").get(projectId) as { n: number };
  if (n + more > PLAN_ITEMS_OPEN_MAX) throw refusal(409, 'plan_items_full', { limit: PLAN_ITEMS_OPEN_MAX });
}

/** The place after every item the project has. */
export const nextPlace = (db: DatabaseSync, projectId: string): number =>
  (db.prepare('SELECT coalesce(max(rank), 0) + 1 AS n FROM plan_items WHERE project_id=?').get(projectId) as { n: number }).n;

// ---------- the work on an item ----------

/**
 * What the tasks linked to an item of the plan have come to: how many are linked, how many of them are merged, how many
 * are not finished and how many were dropped (a dropped one is neither merged nor unfinished), and when the newest merged one
 * was merged.
 */
export function linkedWork(db: DatabaseSync, itemId: string) {
  return db.prepare(`SELECT count(*) AS linked, count(*) FILTER (WHERE t.stage='merged') AS merged,
      count(*) FILTER (WHERE t.stage NOT IN ('merged','dropped')) AS unfinished,
      count(*) FILTER (WHERE t.stage='dropped') AS dropped, max(t.merged_at) FILTER (WHERE t.stage='merged') AS newest
    FROM task_plan_items l JOIN tasks t ON t.id=l.task_id WHERE l.plan_item_id=?`).get(itemId) as { linked: number; merged: number; unfinished: number; dropped: number; newest: number | null };
}

// ---------- Undo ----------

// What adding wrote. The place is left out, so that a later move does not stand in the way, and so is a suggestion to
// drop, which the adding did not write. The state is in: undoing the add of an item that was since dropped or done would
// lose that.
const ADDED = ['project_id', 'kind', 'text', 'asked_by', 'slice', 'state', 'created_at'];

function readAdded(db: DatabaseSync, id: string): Row | null {
  const row = db.prepare(`SELECT ${ADDED.join(', ')} FROM plan_items WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
}

/** Writes an item back at the end of the plan. */
function insert(db: DatabaseSync, id: string, row: Row): void {
  db.prepare(`INSERT INTO plan_items (id, rank, ${ADDED.join(', ')}) VALUES (?,?,${ADDED.map(() => '?').join(',')})`)
    .run(id, nextPlace(db, String(row.project_id)), ...ADDED.map((c) => row[c] as SQLInputValue));
}

// One line for all the items added together: the row id lists them and the row is { item id: what was added }.
// Undoing it deletes what was added, so a weaker token may do that only to one item, added by itself. The line that
// such an Undo writes is its own too, so it can redo it.
registerUndoable('plan_item_adds', {
  topic: 'plan',
  needs: ({ actor, via, before, after }, asker) => Object.keys(after ?? before ?? {}).length !== 1 || actor !== asker.actor || via !== asker.via,
  read(db, ids) {
    const found: Row = {};
    for (const id of ids.split(',')) {
      const row = readAdded(db, id);
      if (row) found[id] = row;
    }
    return Object.keys(found).length ? found : null;
  },
  write(db, ids, row) {
    if (row === null) {
      const remove = db.prepare('DELETE FROM plan_items WHERE id=?');
      for (const id of ids.split(',')) remove.run(id);
      return;
    }
    const items = ids.split(',').map((id) => ({ id, row: row[id] as Row }));
    const project = String(items[0].row.project_id);
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) throw refusal(409, 'restore_need_gone');
    roomFor(db, project, items.filter((i) => i.row.state === 'open').length);
    for (const i of items) insert(db, i.id, i.row);
  },
});

/** The named columns of one item, as they are now. Null when the item is gone. */
export function readColumns(db: DatabaseSync, id: string, columns: string[]): Row | null {
  const row = db.prepare('SELECT * FROM plan_items WHERE id=?').get(id) as Row | undefined;
  return row ? Object.fromEntries(columns.map((c) => [c, row[c]])) : null;
}

export function writeColumns(db: DatabaseSync, id: string, row: Row): void {
  const columns = Object.keys(row);
  db.prepare(`UPDATE plan_items SET ${columns.map((c) => `"${c}"=?`).join(', ')} WHERE id=?`).run(...columns.map((c) => row[c] as SQLInputValue), id);
}

// A change of text or slice: only the columns it changed. One that holds a text is the owner's to take back or redo,
// whoever made it.
registerUndoable('plan_item_edit', {
  topic: 'plan',
  needs: ({ after }) => after !== null && 'text' in after,
  read: (db, id, recorded) => readColumns(db, id, Object.keys(recorded ?? {})),
  write: (db, id, row) => writeColumns(db, id, row!),
});

registerUndoable('plan_item_state', {
  topic: 'plan',
  needs: 'full',
  read: (db, id) => readColumns(db, id, ['state']),
  write(db, id, row) {
    if (row!.state === 'open') {
      const { project_id } = db.prepare('SELECT project_id FROM plan_items WHERE id=?').get(id) as { project_id: string };
      roomFor(db, project_id, 1);
    }
    writeColumns(db, id, row!);
  },
});

registerUndoable('plan_item_suggestion', {
  topic: 'plan',
  needs: 'full',
  read: (db, id) => readColumns(db, id, ['drop_suggested']),
  write: (db, id, row) => writeColumns(db, id, row!),
});

// A move renumbers several items, and one Undo puts all of them back: the row is { item id: place }.
export function readPlaces(db: DatabaseSync, ids: string): Row | null {
  const out: Row = {};
  for (const id of ids.split(',')) {
    const item = db.prepare('SELECT rank FROM plan_items WHERE id=?').get(id) as { rank: number } | undefined;
    if (!item) return null;
    out[id] = item.rank;
  }
  return out;
}

export function writePlaces(db: DatabaseSync, row: Row): void {
  const put = db.prepare('UPDATE plan_items SET rank=? WHERE id=?');
  for (const [id, rank] of Object.entries(row)) put.run(Number(rank), id);
}
registerUndoable('plan_item_order', { topic: 'plan', read: readPlaces, write: (db, _ids, row) => writePlaces(db, row!) });

// ---------- the ways in ----------

/**
 * Adds a list of items to a project's plan, in the order given, all or none, as one line in the undo log. Refuses the
 * whole list when one item is not right or when they would not all fit. `by` is who did it, as the undo log records it.
 * The change id is null when the list is empty.
 */
export function addPlanItems(ctx: Ctx, projectId: string, items: readonly NewPlanItem[], by: { actor: string; via: string }): { ids: string[]; changeId: string | null } {
  const { db } = ctx;
  const done = transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw refusal(404, 'refusal_project_gone');
    const checked = items.map((item) => {
      const kind = itemKind(item.kind);
      return { id: randomUUID(), kind, text: itemText(item.text), askedBy: item.askedBy, slice: itemSlice(kind, item.slice) };
    });
    if (!checked.length) return { ids: [], changeId: null };
    roomFor(db, projectId, checked.length);
    const added: Row = {};
    for (const item of checked) {
      insert(db, item.id, { project_id: projectId, kind: item.kind, text: item.text, asked_by: item.askedBy, slice: item.slice, state: 'open', created_at: ctx.now() });
      added[item.id] = readAdded(db, item.id);
    }
    const ids = checked.map((item) => item.id);
    return { ids, changeId: record(db, { ...by, table: 'plan_item_adds', rowId: ids.join(','), before: null, after: added }) };
  });
  if (done.changeId) ctx.publish({ topic: 'plan' });
  return done;
}

/**
 * Stores why an agent suggests dropping an item. It never changes the item's state: the owner decides. Only an open item
 * takes a suggestion, a newer one replaces the older, and a long one is cut to the length of a plan line. The change id
 * is null when nothing was stored (no such open item, no reason, or the same reason again).
 */
export function suggestDrop(ctx: Ctx, itemId: string, reason: string): { changeId: string | null } {
  const { db } = ctx;
  const why = [...oneLine(reason)].slice(0, PLAN_ITEM_TEXT_MAX).join('');
  const changeId = transaction(db, () => {
    const item = db.prepare('SELECT state, drop_suggested FROM plan_items WHERE id=?').get(itemId) as { state: string; drop_suggested: string | null } | undefined;
    if (!why || item?.state !== 'open' || item.drop_suggested === why) return null;
    writeColumns(db, itemId, { drop_suggested: why });
    return record(db, { actor: 'system', via: 'engine', table: 'plan_item_suggestion', rowId: itemId, before: { drop_suggested: item.drop_suggested }, after: { drop_suggested: why } });
  });
  if (changeId) ctx.publish({ topic: 'plan' });
  return { changeId };
}
