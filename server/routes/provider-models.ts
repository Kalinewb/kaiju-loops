// GET and PUT /api/providers/:id/models: the models of an openai-compat provider, each with a strength. A job for a
// person with no fixed model takes the first listed model of its strength, so the order is kept. PUT replaces the whole
// list, with one Undo. A model name is no secret.
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { TIER_OPTIONS } from '../../shared/setup-schema.ts';
import { words } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

interface Model { id: string; tier: string; label: string }

const MAX_MODELS = 20;
const MAX_ID_LENGTH = 200;
const MAX_LABEL_LENGTH = 60;
const LINE_BREAK = /[\r\n\u2028\u2029]/;
const isTier = (v: unknown): v is string => TIER_OPTIONS.some((o) => o.value === v);

/** The stored list as it is, which is what Undo puts back; damaged text reads as an empty list. */
function storedList(models: string): unknown[] {
  try {
    const list: unknown = JSON.parse(models);
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

/** The stored list as it is shown: entries with no name or no known strength are left out. */
function shown(list: unknown[]): Model[] {
  return list.flatMap((m) => {
    const { id, tier, label } = (m ?? {}) as Partial<Model>;
    if (typeof id !== 'string' || !id || !isTier(tier)) return [];
    return [{ id, tier, label: typeof label === 'string' && label ? label : id }];
  });
}

function find(db: DatabaseSync, id: string): { kind: string; models: string } | undefined {
  return db.prepare('SELECT kind, models FROM providers WHERE id=?').get(id) as { kind: string; models: string } | undefined;
}

registerUndoable('provider_models', {
  topic: 'loops',
  read(db, id): Row {
    const row = find(db, id);
    if (!row) throw refusal(409, 'restore_need_gone'); // only Undo reads through here
    return { models: storedList(row.models) };
  },
  write(db, id, row) {
    db.prepare('UPDATE providers SET models=? WHERE id=?').run(JSON.stringify(row?.models ?? []), id);
  },
});

/** The list as it will be stored, or a refusal when any entry is bad. */
function parseModels(v: unknown): Model[] {
  const bad = () => refusal(400, 'provider_models_bad');
  if (!Array.isArray(v) || v.length > MAX_MODELS) throw bad();
  const seen = new Set<string>();
  return v.map((m) => {
    const entry = (m ?? {}) as { id?: unknown; tier?: unknown; label?: unknown };
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || id.length > MAX_ID_LENGTH || LINE_BREAK.test(id) || seen.has(id) || !isTier(entry.tier)) throw bad();
    seen.add(id);
    if (entry.label !== undefined && entry.label !== null && typeof entry.label !== 'string') throw bad();
    const label = entry.label?.trim() || id;
    // A label that is the id may be as long as the id, so a list that was read can be saved again.
    if (label !== id && (label.length > MAX_LABEL_LENGTH || LINE_BREAK.test(label))) throw bad();
    return { id, tier: entry.tier, label };
  });
}

export function providerModelRoutes(app: Hono<Env>, ctx: EngineContext) {
  const existing = (id: string) => {
    const row = find(ctx.db, id);
    if (!row) throw refusal(404, 'provider_key_no_provider');
    return row;
  };

  app.get('/api/providers/:id/models', (c) => c.json({ models: shown(storedList(existing(c.req.param('id')).models)) }));

  app.put('/api/providers/:id/models', async (c) => {
    const body = await jsonObject(c);
    const id = c.req.param('id');
    const { changeId, models } = transaction(ctx.db, () => {
      const row = existing(id);
      if (row.kind !== 'openai-compat') throw refusal(409, 'provider_models_not_needed');
      const next = parseModels(body.models);
      const before = storedList(row.models);
      // Both lists are built with the same key order, so their text tells whether anything differs.
      if (JSON.stringify(shown(before)) === JSON.stringify(next)) return { changeId: null, models: next };
      ctx.db.prepare('UPDATE providers SET models=? WHERE id=?').run(JSON.stringify(next), id);
      const line = record(ctx.db, { actor: c.get('actor'), via: c.get('via'), table: 'provider_models', rowId: id, before: { models: before }, after: { models: next } });
      return { changeId: line, models: next };
    });
    if (changeId) { ctx.publish({ topic: 'loops' }); c.header('X-Change-Id', changeId); }
    return c.json({ changeId, models, note: words(changeId ? 'provider_models_saved' : 'provider_models_same') });
  });
}
