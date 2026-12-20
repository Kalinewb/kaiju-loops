// A running VibMngr server for tests: a temporary data folder, the app, and a logged-in cookie.
// Modelled on the planner's setup() in test/api.test.ts.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openData } from '../../server/db.ts';
import { Auth, LoginLimiter } from '../../server/auth.ts';
import { createApp } from '../../server/app.ts';
import type { AppOptions } from '../../server/app.ts';
import { safetyCopy, listSafetyCopies } from '../../server/backup.ts';
import { dailyCopies } from '../../server/daily-copies.ts';
import { Hub } from '../../server/stream.ts';

export const PASSWORD = 'correct horse battery';

export interface Reply { status: number; json: any; headers: Headers }

export function setup(opts: { app?: Partial<AppOptions>; keepaliveMs?: number; backlog?: number; password?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vibmngr-test-'));
  const db = openData(dir, () => {}, 'test-fingerprint');
  const auth = new Auth(db);
  if (opts.password !== null) auth.setPassword(opts.password ?? PASSWORD);
  const hub = new Hub({ keepaliveMs: opts.keepaliveMs, backlog: opts.backlog, firstId: 0 });
  const limiter = new LoginLimiter();
  const copies = dailyCopies({ db, dataDir: dir });
  const app = createApp({
    db, auth, hub, limiter, trustProxy: true, dailyCopies: copies, dataDir: dir,
    copyNow: () => safetyCopy(db, dir), manualCopies: () => listSafetyCopies(dir),
    version: 'test', commit: 'test',
    ...opts.app,
  });
  let cookie = '';
  const raw = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    app.request(path, {
      method: init.method ?? 'GET',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http', ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  const read = async (res: Response): Promise<Reply> => {
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
  };
  /** A call as the signed-in owner (after login()). */
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await raw(path, { method, body, headers: { ...(cookie ? { cookie } : {}), ...headers } });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return read(res);
  };
  /** A call with an access token and no login cookie. */
  const withToken = async (token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> =>
    read(await raw(path, { method, body, headers: { authorization: `Bearer ${token}`, ...headers } }));
  /** The raw response of a call as the signed-in owner, for replies that never end (the live stream). */
  const open = (path: string, headers: Record<string, string> = {}) => raw(path, { headers: { ...(cookie ? { cookie } : {}), ...headers } });
  const login = () => call('POST', '/api/auth/login', { password: opts.password ?? PASSWORD });
  /** Makes a token as the owner. Logs in first if needed. */
  const makeToken = async (scope: string, name = `test ${scope}`): Promise<string> => {
    if (!cookie) await login();
    const r = await call('POST', '/api/tokens', { name, scope });
    if (r.status !== 201) throw new Error(`could not make a ${scope} token: ${JSON.stringify(r.json)}`);
    return r.json.token as string;
  };
  const close = () => { try { db.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); };
  return { dir, db, auth, hub, limiter, copies, app, call, raw, read, open, withToken, login, makeToken, close };
}

export interface Frame { id?: string; data?: string; comment?: string }

/** Reads server-sent events from a response one frame at a time. `close()` hangs up, as a browser closing the page does. */
export function frames(res: Response, waitMs = 2000) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const next = async (): Promise<Frame> => {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const f: Frame = {};
        for (const line of raw.split('\n')) {
          if (line.startsWith(':')) f.comment = line.slice(1).trim();
          else if (line.startsWith('id:')) f.id = line.slice(3).trim();
          else if (line.startsWith('data:')) f.data = line.slice(5).trim();
        }
        return f;
      }
      let timer: NodeJS.Timeout | undefined;
      const got = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('no more frames arrived in time')), waitMs); }),
      ]).finally(() => clearTimeout(timer));
      if (got.done) throw new Error('the stream ended');
      buffer += decoder.decode(got.value, { stream: true });
    }
  };
  /** The next frame that carries a message (skips comment lines). */
  const message = async (): Promise<{ id: number; message: unknown }> => {
    for (;;) { const f = await next(); if (f.data !== undefined) return { id: Number(f.id), message: JSON.parse(f.data) }; }
  };
  return { next, message, close: () => reader.cancel() };
}
