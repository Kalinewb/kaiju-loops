// The routes of a project's plan items: list, add, change the text or the slice, move, drop, keep and open again. Every change
// is one line in the undo log, so one Undo takes it back, and the open screens are told ('plan'). The list also says, for
// each open part with tasks, how many of them are merged; reading it writes nothing.
//
// ONLY THE OWNER DROPS AN ITEM OR CHANGES WHAT IT SAYS: the drop route below is the one place that sets 'dropped', and
// PATCH the one that changes a text. Both answer only a login or a full access token (PATCH without a text, so a change
// of slice alone, works for an "operate" token). No AI role can drop: the engine can only suggest it (suggestDrop in
// server/engine/plan-items.ts, which never changes the state). The owner's "no" to such a suggestion is the keep route,
// for the same two only. Opening an item again leaves a suggestion standing, so that the owner always sees why it was
// made. Undo asks for the same level (see the tables there).
import type { DatabaseSync } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import type { Changed, PlanItem, PlanItems } from '../../shared/plan.ts';
import { words } from '../../shared/words.ts';
import { record } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
// Loading this also registers the Undo of every change made here.
import { addPlanItems, itemSlice, itemText, linkedWork, nextPlace, readColumns, readPlaces, roomFor, writeColumns, writePlaces } from '../engine/plan-items.ts';
import type { Env } from '../http/guard.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { projectOf } from './project-of.ts';

/** How far an open part has got, from its tasks; nothing for any other item, or with no task that counts. */
function progressOf(db: DatabaseSync, item: PlanItem): Pick<PlanItem, 'progress'> {
  if (item.state !== 'open' || item.kind !== 'part') return {};
  const { merged, unfinished } = linkedWork(db, item.id);
  const total = merged + unfinished;
  if (total === 0) return {};
  const { tech, plain } = words(unfinished ? 'tasks_progress' : 'plan_part_all_merged', { merged, total });
  return { progress: { tech, plain } };
}

/** Whole-app promises and what is not included come after the slices. */
function list(db: DatabaseSync, projectId: string): PlanItems {
  const all = db.prepare(`SELECT id, project_id AS projectId, kind, text, asked_by AS askedBy, slice, state, drop_suggested AS dropSuggested, created_at AS createdAt
    FROM plan_items WHERE project_id=? ORDER BY slice IS NULL, slice, rank, created_at, rowid`).all(projectId) as unknown as PlanItem[];
  const items = all.map((i): PlanItem => ({ ...i, ...progressOf(db, i) }));
  return { items: items.filter((i) => i.state !== 'dropped'), dropped: items.filter((i) => i.state === 'dropped') };
}

interface Item { project_id: string; kind: PlanItem['kind']; text: string; slice: number | null; state: PlanItem['state'] }

function existing(db: DatabaseSync, id: string): Item {
  const item = db.prepare('SELECT project_id, kind, text, slice, state FROM plan_items WHERE id=?').get(id) as unknown as Item | undefined;
  if (!item) throw refusal(404, 'plan_item_gone');
  return item;
}

/** The login, or a full access token: the level the owner acts at. `code` says what was refused. */
function requireOwner(c: Context<Env>, code: 'plan_item_drop_owner_only' | 'plan_item_text_owner_only' | 'plan_item_keep_owner_only'): void {
  const scope = c.get('scope');
  if (scope === 'owner' || scope === 'full') return;
  const no = refusal(403, code);
  no.extra = { ...no.extra, needs_scope: 'full', token_scope: scope }; // the two fields the guard sends
  throw no;
}

export function planItemRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish' | 'now'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });

  /** Makes one change in a transaction, tells the screens once it is in, and names its undo line. */
  function change<T extends Changed>(c: Context<Env>, work: () => T) {
    const done = transaction(db, work);
    if (done.changeId) {
      ctx.publish({ topic: 'plan' });
      c.header('X-Change-Id', done.changeId);
    }
    return c.json(done);
  }

  app.get('/api/projects/:project/plan-items', (c) => c.json(list(db, projectOf(db, c.req.param('project'))) satisfies PlanItems));

  // What is typed here was asked for by the owner.
  app.post('/api/projects/:project/plan-items', async (c) => {
    const body = await jsonObject(c);
    const project = projectOf(db, c.req.param('project'));
    // addPlanItems checks all three fields and publishes.
    const { ids: [id], changeId } = addPlanItems(ctx, project, [{ kind: body.kind, text: body.text, slice: body.slice, askedBy: 'owner' }], by(c));
    c.header('X-Change-Id', changeId!);
    return c.json({ id, changeId, note: words('plan_item_added', { id }) }, 201);
  });

  app.patch('/api/plan-items/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    // Refused whole, also with a slice beside it and also when the text says what it said.
    if ('text' in body) requireOwner(c, 'plan_item_text_owner_only');
    return change(c, () => {
      const item = existing(db, id);
      if (!('text' in body) && !('slice' in body)) throw refusal(400, 'plan_item_no_text');
      const next: Record<string, string | number | null> = {};
      const text = 'text' in body ? itemText(body.text) : item.text;
      const slice = 'slice' in body ? itemSlice(item.kind, body.slice) : item.slice;
      if (text !== item.text) next.text = text;
      if (slice !== item.slice) {
        next.slice = slice;
        next.rank = nextPlace(db, item.project_id); // it joins the end of its new slice
      }
      const columns = Object.keys(next);
      if (!columns.length) return { changeId: null, note: words('plan_item_same', { id }) };
      const before = readColumns(db, id, columns)!;
      writeColumns(db, id, next);
      const changeId = record(db, { ...by(c), table: 'plan_item_edit', rowId: id, before, after: readColumns(db, id, columns) });
      return { changeId, note: words('plan_item_changed', { id }) };
    });
  });

  // Trades places with the neighbour in the same slice. Without a slice, promises and what is not included are two
  // lists of their own.
  app.post('/api/plan-items/:id/move', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    const dir = body.dir;
    if (dir !== 'up' && dir !== 'down') throw refusal(400, 'plan_item_bad_direction');
    return change(c, () => {
      const item = existing(db, id);
      if (item.state === 'dropped') throw refusal(409, 'plan_item_is_dropped');
      const group = db.prepare(`SELECT id, rank FROM plan_items WHERE project_id=? AND state<>'dropped' AND slice IS ? AND (slice IS NOT NULL OR kind=?)
        ORDER BY rank, created_at, rowid`).all(item.project_id, item.slice, item.kind) as unknown as { id: string; rank: number }[];
      const at = group.findIndex((g) => g.id === id);
      const to = at + (dir === 'up' ? -1 : 1);
      if (!group[to]) return { changeId: null, note: words('plan_item_at_end', { id, end: dir === 'up' ? 'first' : 'last' }) };
      const order = group.map((g) => g.id);
      [order[at], order[to]] = [order[to], order[at]];
      // The group keeps its places; numbers that two items shared are pulled apart.
      let last = -Infinity;
      const places = group.map((g) => (last = Math.max(g.rank, last + 1)));
      const moved = order.map((other, i) => ({ other, rank: places[i] })).filter((m) => group.find((g) => g.id === m.other)!.rank !== m.rank);
      const ids = moved.map((m) => m.other).join(',');
      const before = readPlaces(db, ids)!;
      writePlaces(db, Object.fromEntries(moved.map((m) => [m.other, m.rank])));
      const changeId = record(db, { ...by(c), table: 'plan_item_order', rowId: ids, before, after: readPlaces(db, ids) });
      return { changeId, note: words('plan_item_moved', { id, dir }) };
    });
  });

  function setState(c: Context<Env>, id: string, state: 'open' | 'dropped') {
    const before = readColumns(db, id, ['state'])!;
    writeColumns(db, id, { state });
    return record(db, { ...by(c), table: 'plan_item_state', rowId: id, before, after: { state } });
  }

  app.post('/api/plan-items/:id/drop', (c) => {
    requireOwner(c, 'plan_item_drop_owner_only');
    const id = c.req.param('id');
    return change(c, () => {
      if (existing(db, id).state === 'dropped') return { changeId: null, note: words('plan_item_already_dropped', { id }) };
      return { changeId: setState(c, id, 'dropped'), note: words('plan_item_dropped', { id }) };
    });
  });

  // Takes the suggestion to drop away and leaves the item as it is, whatever its state.
  app.post('/api/plan-items/:id/keep', (c) => {
    requireOwner(c, 'plan_item_keep_owner_only');
    const id = c.req.param('id');
    return change(c, () => {
      existing(db, id);
      const before = readColumns(db, id, ['drop_suggested'])!;
      if (before.drop_suggested === null) return { changeId: null, note: words('plan_item_no_suggestion', { id }) };
      const after = { drop_suggested: null };
      writeColumns(db, id, after);
      const changeId = record(db, { ...by(c), table: 'plan_item_suggestion', rowId: id, before, after });
      return { changeId, note: words('plan_item_kept', { id }) };
    });
  });

  app.post('/api/plan-items/:id/open', (c) => {
    const id = c.req.param('id');
    return change(c, () => {
      const item = existing(db, id);
      if (item.state === 'open') return { changeId: null, note: words('plan_item_already_open', { id }) };
      roomFor(db, item.project_id, 1);
      return { changeId: setState(c, id, 'open'), note: words('plan_item_opened', { id }) };
    });
  });
}
