// GET /api/providers: the AI providers the server knows, how each connects, whether it is connected and how many people
// use it. A command-line provider is connected when a machine has it ready; an openai-compat one when it has an address
// and a saved key. The route looks only at whether a key exists in the secrets file and never sends it. The address shown
// for an openai-compat provider is cut to scheme, host and path, so a key in the address cannot reach the screen.
// PUT and DELETE /api/providers/:id/key: the owner (or a full token) saves or removes an openai-compat provider's key in
// the secrets file. No answer holds the key. No changes row is written: an Undo would have to keep the key in the
// database, so DELETE is the way back.
// POST /api/providers/connect: the owner (or a full token) adds an openai-compat address, with one Undo. An address
// that could carry a key is refused, so no key reaches the database through it.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Hono } from 'hono';
import type { ProviderEntry, ProvidersAnswer } from '../../shared/providers.ts';
import { words } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import type { EngineContext } from '../engine/context.ts';
import { KeyFileError, providerKey, removeProviderKey, saveProviderKey } from '../engine/keys.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

const HOW: Record<string, string> = {
  'claude-code': 'your Claude plan',
  'codex-cli': 'a program installed on a machine',
  'gemini-cli': 'a program installed on a machine',
  opencode: 'a program installed on a machine',
};
const NO_ADDRESS = 'an address you give';
const MAX_KEY_LENGTH = 4096;
const MAX_NAME_LENGTH = 60;
const MAX_ADDRESS_LENGTH = 500;

const COLUMNS = ['kind', 'name', 'base_url', 'models', 'created_at'];
const readProvider = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare(`SELECT ${COLUMNS.join(', ')} FROM providers WHERE id=?`).get(id) as Row | undefined;
  return row ? { ...row } : null;
};
const addressTaken = (db: DatabaseSync, address: string): boolean => !!db.prepare('SELECT 1 FROM providers WHERE base_url=?').get(address);

// Only adding is recorded, so a write either removes the row or puts a removed one back.
registerUndoable('providers', {
  topic: 'loops',
  needs: 'full', // like adding one: see /api/providers/connect in auth.ts
  read: readProvider,
  write(db, id, row) {
    if (row && addressTaken(db, String(row.base_url))) throw refusal(409, 'restore_newer_work');
    try {
      // A person or a run record that points at the provider makes the delete fail.
      if (row === null) { db.prepare('DELETE FROM providers WHERE id=?').run(id); return; }
      db.prepare(`INSERT INTO providers (id, ${COLUMNS.join(', ')}) VALUES (?,${COLUMNS.map(() => '?').join(',')})`)
        .run(id, ...COLUMNS.map((c) => row[c] as SQLInputValue));
    } catch { throw refusal(409, 'restore_newer_work'); }
  },
});

function parseName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH || /[\r\n\u2028\u2029]/.test(name)) throw refusal(400, 'provider_connect_no_name');
  return name;
}

function parseAddress(v: unknown): string {
  const address = typeof v === 'string' ? v.trim() : '';
  const bad = () => refusal(400, 'provider_connect_bad_address');
  // The text itself is searched: new URL reports an empty query or fragment as none, and drops tabs and line breaks,
  // so what it judged would not be what is stored.
  if (!address || address.length > MAX_ADDRESS_LENGTH || /[\s\p{Cc}?#]/u.test(address)) throw bad();
  let url: URL;
  try { url = new URL(address); } catch { throw bad(); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) throw bad();
  return address;
}

/** Refuses unless this provider exists and is one that is reached with a key. */
function requireKeyProvider(ctx: EngineContext, id: string): void {
  const row = ctx.db.prepare('SELECT kind FROM providers WHERE id = ?').get(id) as { kind: string } | undefined;
  if (!row) throw refusal(404, 'provider_key_no_provider');
  if (row.kind !== 'openai-compat') throw refusal(409, 'provider_key_not_needed');
}

/** Runs a change to the secrets file; a file that stops it becomes a refusal that says what to do. */
function changeKeyFile(change: () => void): void {
  try {
    change();
  } catch (e) {
    if (e instanceof KeyFileError) throw refusal(503, `provider_keys_${e.reason}`);
    throw e;
  }
}

function howText(kind: string, baseUrl: string | null): string {
  if (kind !== 'openai-compat') return HOW[kind] ?? NO_ADDRESS;
  const raw = baseUrl?.trim();
  if (!raw) return NO_ADDRESS;
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch { return NO_ADDRESS; }
}

export function providerRoutes(app: Hono<Env>, ctx: EngineContext) {
  app.get('/api/providers', (c) => {
    const rows = ctx.db.prepare(`SELECT v.id, v.kind, v.name, v.base_url,
      (SELECT COUNT(*) FROM machine_providers m WHERE m.provider_id = v.id AND m.ok = 1) AS machines,
      (SELECT COUNT(*) FROM people p WHERE p.provider_id = v.id) AS used_by,
      (SELECT m.note_tech FROM machine_providers m WHERE m.provider_id = v.id AND (m.note_tech IS NOT NULL OR m.note_plain IS NOT NULL)
        ORDER BY m.checked_at DESC, m.machine_id LIMIT 1) AS note_tech,
      (SELECT m.note_plain FROM machine_providers m WHERE m.provider_id = v.id AND (m.note_tech IS NOT NULL OR m.note_plain IS NOT NULL)
        ORDER BY m.checked_at DESC, m.machine_id LIMIT 1) AS note_plain
      FROM providers v`).all() as { id: string; kind: string; name: string; base_url: string | null; machines: number; used_by: number; note_tech: string | null; note_plain: string | null }[];
    const providers: ProviderEntry[] = rows.map((r) => {
      // No machine checks an openai-compat provider with its key, so what the machines report says nothing about it.
      const keyed = r.kind === 'openai-compat';
      const hasKey = keyed && providerKey(ctx.dataDir, r.id) !== undefined;
      const connected = keyed ? hasKey && !!r.base_url?.trim() : r.machines > 0;
      const hasNote = !keyed && !connected && (r.note_tech !== null || r.note_plain !== null);
      const status = keyed
        ? words(connected ? 'provider_key_ready' : 'provider_needs_key')
        : connected ? words('provider_connected', { machines: r.machines }) : words('provider_not_connected');
      return {
        id: r.id, kind: r.kind, name: r.name, how: howText(r.kind, r.base_url), connected, machines: r.machines, usedBy: r.used_by,
        hasKey, status,
        note: hasNote ? { tech: r.note_tech ?? r.note_plain ?? '', plain: r.note_plain ?? r.note_tech ?? '' } : null,
      };
    });
    providers.sort((a, b) => Number(b.connected) - Number(a.connected) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const people = (ctx.db.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number }).n;
    const answer: ProvidersAnswer = { providers, people };
    return c.json(answer);
  });

  app.post('/api/providers/connect', async (c) => {
    const body = await jsonObject(c);
    const name = parseName(body.name);
    const address = parseAddress(body.base_url);
    const id = randomUUID();
    const changeId = transaction(ctx.db, () => {
      if (addressTaken(ctx.db, address)) throw refusal(409, 'provider_connect_same_address');
      ctx.db.prepare("INSERT INTO providers (id, kind, name, models, base_url, created_at) VALUES (?,'openai-compat',?,'[]',?,?)").run(id, name, address, ctx.now());
      return record(ctx.db, { actor: c.get('actor'), via: c.get('via'), table: 'providers', rowId: id, before: null, after: readProvider(ctx.db, id) });
    });
    ctx.publish({ topic: 'loops' });
    c.header('X-Change-Id', changeId);
    return c.json({ changeId, id, note: words('provider_added', { name }) }, 201);
  });

  app.put('/api/providers/:id/key', async (c) => {
    const body = await jsonObject(c);
    const id = c.req.param('id');
    requireKeyProvider(ctx, id);
    const key = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    if (key === '' || key.length > MAX_KEY_LENGTH) throw refusal(400, 'provider_key_empty');
    changeKeyFile(() => saveProviderKey(ctx.dataDir, id, key));
    return c.json({ ok: true, note: words('provider_key_saved') });
  });

  app.delete('/api/providers/:id/key', (c) => {
    const id = c.req.param('id');
    requireKeyProvider(ctx, id);
    changeKeyFile(() => removeProviderKey(ctx.dataDir, id));
    return c.json({ ok: true, note: words('provider_key_removed') });
  });
}
