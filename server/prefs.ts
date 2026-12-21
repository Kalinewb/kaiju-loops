import type { DatabaseSync } from 'node:sqlite';
import { MODES, SETUP_VIEWS, defaultSetupView } from '../shared/api.ts';
import type { Me, Mode, SetupView } from '../shared/api.ts';
import { OWNER_ID } from './auth.ts';
import { readPrefs, record } from './changes.ts';
import { transaction } from './db.ts';
import { HttpError } from './http/errors.ts';
import { words } from '../shared/words.ts';
import type { PREFS_REFUSAL_CODES, WordParams } from '../shared/words.ts';

/** A new install starts in Simple mode. */
export const DEFAULT_MODE: Mode = 'simple';

/**
 * Who is signed in and how the app opens. `mode` is stored, or simple until chosen. `setup` is what the owner chose,
 * or, while they never chose, the one that goes with the mode (so changing only the mode changes where setup opens).
 */
export function getMe(db: DatabaseSync): Me {
  const user = db.prepare('SELECT id, name FROM users WHERE id=?').get(OWNER_ID) as { id: string; name: string };
  const stored = readPrefs(db);
  const mode = (MODES as readonly string[]).includes(stored.mode) ? stored.mode as Mode : DEFAULT_MODE;
  const setup = (SETUP_VIEWS as readonly string[]).includes(stored.setup) ? stored.setup as SetupView : defaultSetupView(mode);
  return { user, mode, setup };
}

/** Refuses with the words for `code`: the plain one is the error, the code and the technical one ride along. */
function refuse(code: (typeof PREFS_REFUSAL_CODES)[number], params: WordParams = {}): HttpError {
  const w = words(code, params);
  return new HttpError(400, w.plain, { code, tech: w.tech });
}

/** Checks the body of PATCH /api/me/prefs and returns only the two known keys. Anything else is refused. */
function parsePatch(body: unknown): { mode?: Mode; setup?: SetupView } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw refuse('prefs_bad_body');
  const b = body as Record<string, unknown>;
  const extra = Object.keys(b).filter((k) => k !== 'mode' && k !== 'setup');
  if (extra.length) throw refuse('prefs_unknown_key', { key: extra[0] });
  if (b.mode !== undefined && !(MODES as readonly unknown[]).includes(b.mode)) throw refuse('prefs_bad_mode');
  if (b.setup !== undefined && !(SETUP_VIEWS as readonly unknown[]).includes(b.setup)) throw refuse('prefs_bad_setup');
  return { mode: b.mode as Mode | undefined, setup: b.setup as SetupView | undefined };
}

/**
 * Saves the preferences that were sent, as one line in the undo log. `changeId` is null when nothing changed
 * (nothing sent, or what was sent is already so).
 */
export function patchPrefs(db: DatabaseSync, body: unknown, by: { actor: string; via: string }): { me: Me; changeId: string | null } {
  const patch = parsePatch(body);
  const changeId = transaction(db, () => {
    const before = readPrefs(db);
    const after = { ...before };
    if (patch.mode !== undefined) after.mode = patch.mode;
    if (patch.setup !== undefined) after.setup = patch.setup;
    if (JSON.stringify(Object.entries(after).sort()) === JSON.stringify(Object.entries(before).sort())) return null;
    const put = db.prepare('INSERT INTO prefs (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value');
    for (const k of ['mode', 'setup'] as const) if (patch[k] !== undefined) put.run(OWNER_ID, k, patch[k]);
    return record(db, { ...by, table: 'prefs', rowId: OWNER_ID, before, after });
  });
  return { me: getMe(db), changeId };
}
