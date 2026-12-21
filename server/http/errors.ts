import type { Context } from 'hono';
import { words } from '../../shared/words.ts';

/** A failure the person can act on: the message is shown as it is, so it is written in plain words. */
export class HttpError extends Error {
  status: number;
  extra?: object;
  constructor(status: number, message: string, extra?: object) { super(message); this.status = status; this.extra = extra; }
}

/**
 * Asks the guard's re-check, if it left one on the request, whether the caller is still allowed now that the body is in.
 * A token revoked or a login ended while the body was arriving gets nothing (401). Every route that changes something
 * after reading a body asks this before it changes anything: `jsonObject`, `optionalBody` and the runner's log piece.
 */
export function recheckCaller(c: Context<any>): void {
  const recheck = c.get('recheck') as (() => string | null) | undefined;
  const refused = recheck?.();
  if (refused) throw new HttpError(401, refused);
}

/**
 * The request body, which must be a JSON object. Anything else is the caller's mistake (400), not a server fault.
 * The caller was checked before the body arrived; it is asked again now that the body is in (see `recheckCaller`).
 */
export async function jsonObject(c: Context<any>): Promise<any> {
  const b: unknown = await c.req.json().catch(() => null);
  recheckCaller(c);
  if (!b || typeof b !== 'object' || Array.isArray(b)) { const w = words('json_not_object'); throw new HttpError(400, w.plain, { code: 'json_not_object', tech: w.tech }); }
  return b;
}

/** A body that may be left out: an empty one is {}, and the caller is re-checked then too. Otherwise as `jsonObject`. */
export async function optionalBody(c: Context<any>): Promise<Record<string, unknown>> {
  if ((await c.req.text()) !== '') return jsonObject(c);
  recheckCaller(c);
  return {};
}

/** The wait left on a lockout, rounded up to whole minutes: "1 minute", "4 minutes". */
export function minutesLeft(seconds: number): string {
  const n = Math.ceil(seconds / 60);
  return n === 1 ? '1 minute' : `${n} minutes`;
}
