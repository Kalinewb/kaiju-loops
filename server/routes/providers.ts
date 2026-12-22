// GET /api/providers: the AI providers the server knows, how each connects, whether a machine has it ready and how many
// people use it. It never reads the secrets file; the address shown for an openai-compat provider is cut to scheme, host
// and path, so a key in the address cannot reach the screen.
// PUT and DELETE /api/providers/:id/key: the owner (or a full token) saves or removes an openai-compat provider's key in
// the secrets file. No answer holds the key. No changes row is written: an Undo would have to keep the key in the
// database, so DELETE is the way back.
import type { Hono } from 'hono';
import type { ProviderEntry, ProvidersAnswer } from '../../shared/providers.ts';
import { words } from '../../shared/words.ts';
import type { EngineContext } from '../engine/context.ts';
import { removeProviderKey, saveProviderKey } from '../engine/keys.ts';
import { jsonObject } from '../http/errors.ts';
import type { Env } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';

const HOW: Record<string, string> = {
  'claude-code': 'your Claude plan',
  'codex-cli': 'the Codex command on a machine',
  'gemini-cli': 'the Gemini command on a machine',
  opencode: 'the OpenCode command on a machine',
};
const NO_ADDRESS = 'an address you give';
const MAX_KEY_LENGTH = 4096;

/** Refuses unless this provider exists and is one that is reached with a key. */
function requireKeyProvider(ctx: EngineContext, id: string): void {
  const row = ctx.db.prepare('SELECT kind FROM providers WHERE id = ?').get(id) as { kind: string } | undefined;
  if (!row) throw refusal(404, 'provider_key_no_provider');
  if (row.kind !== 'openai-compat') throw refusal(409, 'provider_key_not_needed');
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
      const connected = r.machines > 0;
      const hasNote = !connected && (r.note_tech !== null || r.note_plain !== null);
      return {
        id: r.id, kind: r.kind, name: r.name, how: howText(r.kind, r.base_url), connected, machines: r.machines, usedBy: r.used_by,
        status: connected ? words('provider_connected', { machines: r.machines }) : words('provider_not_connected'),
        note: hasNote ? { tech: r.note_tech ?? r.note_plain ?? '', plain: r.note_plain ?? r.note_tech ?? '' } : null,
      };
    });
    providers.sort((a, b) => Number(b.connected) - Number(a.connected) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const people = (ctx.db.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number }).n;
    const answer: ProvidersAnswer = { providers, people };
    return c.json(answer);
  });

  app.put('/api/providers/:id/key', async (c) => {
    const body = await jsonObject(c);
    const id = c.req.param('id');
    requireKeyProvider(ctx, id);
    const key = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    if (key === '' || key.length > MAX_KEY_LENGTH) throw refusal(400, 'provider_key_empty');
    saveProviderKey(ctx.dataDir, id, key);
    return c.json({ ok: true, note: words('provider_key_saved') });
  });

  app.delete('/api/providers/:id/key', (c) => {
    const id = c.req.param('id');
    requireKeyProvider(ctx, id);
    removeProviderKey(ctx.dataDir, id);
    return c.json({ ok: true, note: words('provider_key_removed') });
  });
}
