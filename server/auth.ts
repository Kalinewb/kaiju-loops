import { scryptSync, randomBytes, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './db.ts';

function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(pw: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const got = scryptSync(pw, Buffer.from(salt, 'hex'), 64);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export const MIN_PASSWORD = 12;

/** The one refusal of a new password. Its message is written for the person choosing it. */
export class PasswordTooShortError extends Error {
  constructor() { super(`Password must be at least ${MIN_PASSWORD} characters.`); }
}

/** The password was saved again after it was checked (by the set-password command, say), so nothing was written. */
export class PasswordChangedError extends Error {
  constructor() { super('The password was changed after it was checked.'); }
}

/** The one user of an installation. Its row is made by the first migration. */
export const OWNER_ID = 'owner';

/** How long a login lasts when VIBMNGR_SESSION_DAYS is unset or unusable. */
export const DEFAULT_SESSION_DAYS = 14;
/** The longest login cookie the web framework accepts (400 days); a longer one makes every login fail. */
export const MAX_SESSION_DAYS = 400;

/** The number of days a login lasts: the default for anything that is not a number above 0, at most 400. */
export function usableSessionDays(days: number): number {
  if (!Number.isFinite(days) || days <= 0) return DEFAULT_SESSION_DAYS;
  return Math.min(days, MAX_SESSION_DAYS);
}

/**
 * One plain sentence for the start-up log when the VIBMNGR_SESSION_DAYS setting is replaced or capped,
 * or null when it is unset or used as written.
 */
export function sessionDaysNotice(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const asked = Number(raw);
  const used = usableSessionDays(asked);
  if (used === asked) return null;
  return used === MAX_SESSION_DAYS && Number.isFinite(asked) && asked > MAX_SESSION_DAYS
    ? `VIBMNGR_SESSION_DAYS is ${raw.trim()}, which is longer than the ${MAX_SESSION_DAYS} days a login can last, so logins last ${used} days.`
    : `VIBMNGR_SESSION_DAYS is ${raw.trim() ? `"${raw}"` : 'empty'}, which is not a number of days above 0, so logins last ${used} days.`;
}

export class Auth {
  db: DatabaseSync;
  sessionDays: number;
  constructor(db: DatabaseSync, sessionDays = DEFAULT_SESSION_DAYS) { this.db = db; this.sessionDays = usableSessionDays(sessionDays); }

  hasPassword(): boolean { return !!this.db.prepare('SELECT 1 FROM users WHERE id=? AND password_hash IS NOT NULL').get(OWNER_ID); }
  /**
   * Runs `write` as one change, only while `matched` (from `match`) is still the stored hash. Otherwise it throws
   * PasswordChangedError and writes nothing. Another program can save a password at any moment, so whatever a checked
   * password allows is written through here.
   */
  whileStored<T>(matched: string, write: () => T): T {
    return transaction(this.db, () => {
      if (this.storedHash() !== matched) throw new PasswordChangedError();
      return write();
    });
  }
  /**
   * Stores the new password and ends every login, all or nothing. `andThen` is written in the same change (the new
   * login of the person who asked) and is told whether this is the first password; when anything fails, the old
   * password and every login stay as they were. With `matched`, the current password the caller checked, nothing is
   * written once another one has been saved (PasswordChangedError).
   */
  setPassword<T = void>(pw: string, andThen?: (first: boolean) => T, matched?: string): T | undefined {
    if (pw.length < MIN_PASSWORD) throw new PasswordTooShortError();
    const hash = hashPassword(pw); // slow, so it is made before the data is held
    const write = () => {
      const first = !this.hasPassword();
      this.db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, OWNER_ID);
      this.db.prepare('DELETE FROM sessions').run(); // changing the password logs everyone out
      return andThen?.(first);
    };
    return matched === undefined ? transaction(this.db, write) : this.whileStored(matched, write);
  }
  private storedHash(): string | null {
    const r = this.db.prepare('SELECT password_hash FROM users WHERE id=?').get(OWNER_ID) as { password_hash: string | null } | undefined;
    return r?.password_hash ?? null;
  }
  /** The stored hash that this password matches, or null when it is wrong. Slow: never call it while the data is held. */
  match(pw: string): string | null {
    const stored = this.storedHash();
    return stored && verifyPassword(pw, stored) ? stored : null;
  }
  check(pw: string): boolean { return this.match(pw) !== null; }
  private h(token: string) { return createHash('sha256').update(token).digest('hex'); }
  createSession(): { token: string; maxAge: number } {
    const token = randomBytes(32).toString('base64url');
    const maxAge = this.sessionDays * 86400;
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    this.db.prepare('INSERT INTO sessions (token_hash, expires_at, user_id) VALUES (?,?,?)').run(this.h(token), Date.now() + maxAge * 1000, OWNER_ID);
    return { token, maxAge };
  }
  validSession(token: string | undefined): boolean {
    if (!token) return false;
    const r = this.db.prepare('SELECT expires_at FROM sessions WHERE token_hash=?').get(this.h(token)) as { expires_at: number } | undefined;
    return !!r && r.expires_at > Date.now();
  }
  destroy(token: string | undefined) { if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(this.h(token)); }
}

export function isPrivateIp(ip: string): boolean {
  ip = ip.replace(/^::ffff:/, '');
  if (ip === '::1' || /^127\./.test(ip)) return true;
  if (/^10\./.test(ip) || /^192\.168\./.test(ip)) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip)) return true;
  return false;
}

/** Slows down password guessing: 5 free tries, then a lockout that doubles up to one hour. */
export class LoginLimiter {
  private m = new Map<string, { fails: number; until: number; sources?: Set<string> }>();
  now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }
  retryAfter(key: string): number {
    const e = this.m.get(key);
    return e && e.until > this.now() ? Math.ceil((e.until - this.now()) / 1000) : 0;
  }
  /**
   * "free" is how many wrong tries are allowed before the lockout starts (5 unless a caller wants it looser).
   * "source" names who made the wrong try (a token id), so a shared counter can tell one guesser from several.
   */
  fail(key: string, free = 5, source?: string) {
    const e = this.m.get(key) ?? { fails: 0, until: 0 };
    e.fails++;
    if (source !== undefined) (e.sources ??= new Set()).add(source);
    if (e.fails >= free) e.until = this.now() + Math.min(60, 2 ** (e.fails - free)) * 60_000;
    this.m.set(key, e);
  }
  /** The different sources that made the wrong tries counted on this key since it was last cleared. */
  sources(key: string): string[] { return [...(this.m.get(key)?.sources ?? [])]; }
  ok(key: string) { this.m.delete(key); }
}

/**
 * Token power levels, weakest first among the three a person can make.
 * - read:    look at everything (GET), except the keys to the house below.
 * - operate: do everything you can do when logged in, except tokens, the password, backups and settings.
 * - full:    everything you can do when logged in, including those. Never the machine routes.
 * - runner:  a machine's own token. It reaches only /api/runner/*, and nothing else.
 */
export const TOKEN_SCOPES = ['read', 'operate', 'full', 'runner'] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];
/** The levels a person may ask for when making a token. A machine's token is made by adding a machine. */
export const PERSON_SCOPES = ['read', 'operate', 'full'] as const;

/** What a machine's token may reach, and what no other token may reach. */
const RUNNER_ROUTES = /^\/api\/runner(\/|$)/;
/** The keys to the house: only a full token (or you, logged in) may call these. */
const OWNER_ONLY = /^\/api\/(auth|tokens|backups|settings|machines\/join-code|providers\/connect|providers\/[^/]+\/key|providers\/[^/]+(?=\/?$))(\/|$)/;

/**
 * The one place that decides which API calls a token may make. Written once for every route, so a new route needs
 * no change here: a level is a rule about the path, not a list of routes. An unknown level (a damaged row) gets nothing.
 */
export function tokenMay(scope: string, method: string, path: string): boolean {
  if (scope === 'runner') return RUNNER_ROUTES.test(path);
  // Compared in a plain form, so that a doubled slash or capitals never slip past a rule meant to hold.
  const plain = path.replace(/\/{2,}/g, '/').toLowerCase();
  if (RUNNER_ROUTES.test(plain)) return false;
  if (scope === 'full') return true;
  if (scope === 'operate') return !OWNER_ONLY.test(plain);
  if (scope === 'read') return (method === 'GET' || method === 'HEAD') && !OWNER_ONLY.test(plain);
  return false;
}

/** The weakest power level that may make this call, for refusal messages. */
export function scopeNeeded(method: string, path: string): TokenScope {
  return TOKEN_SCOPES.find((s) => tokenMay(s, method, path)) ?? 'full';
}

const TOKEN_FORMAT = /^(vmt|vmr)_[A-Za-z0-9_-]{20,}$/;

/** Access tokens. Only a hash is stored, so a token is shown once and cannot be read back. */
export class ApiTokens {
  db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }
  private h(t: string) { return createHash('sha256').update(t).digest('hex'); }
  /** A person's token is `vmt_…`; a machine's (scope runner, with the machine it belongs to) is `vmr_…`. */
  create(name: string, scope: string = 'read', machineId?: string): { id: string; token: string; scope: string } {
    const n = name.trim().slice(0, 60);
    if (!n) throw new Error('Give the token a name.');
    if (!(TOKEN_SCOPES as readonly string[]).includes(scope)) throw new Error('Unknown token power level. Use one of: ' + PERSON_SCOPES.join(', ') + '.');
    if ((scope === 'runner') !== (machineId !== undefined)) throw new Error('Only a machine has a runner token.');
    const token = (scope === 'runner' ? 'vmr_' : 'vmt_') + randomBytes(32).toString('base64url');
    const id = randomUUID();
    this.db.prepare('INSERT INTO api_tokens (id,name,token_hash,created_at,scope,machine_id) VALUES (?,?,?,?,?,?)').run(id, n, this.h(token), Date.now(), scope, machineId ?? null);
    return { id, token, scope };
  }
  verify(token: string): { id: string; name: string; scope: string } | null {
    if (!TOKEN_FORMAT.test(token)) return null;
    const r = this.db.prepare('SELECT id, name, scope FROM api_tokens WHERE token_hash=?').get(this.h(token)) as { id: string; name: string; scope: string } | undefined;
    if (!r) return null;
    this.db.prepare('UPDATE api_tokens SET last_used=? WHERE id=?').run(Date.now(), r.id);
    return r;
  }
  /** People's tokens only: a machine's token is shown and revoked with its machine. */
  list() { return this.db.prepare("SELECT id, name, scope, created_at, last_used FROM api_tokens WHERE scope <> 'runner' ORDER BY created_at").all(); }
  revoke(id: string) { this.db.prepare('DELETE FROM api_tokens WHERE id=?').run(id); }
}
