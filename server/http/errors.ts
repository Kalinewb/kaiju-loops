import type { Context } from 'hono';

/** A failure the person can act on: the message is shown as it is, so it is written in plain words. */
export class HttpError extends Error {
  status: number;
  extra?: object;
  constructor(status: number, message: string, extra?: object) { super(message); this.status = status; this.extra = extra; }
}

/**
 * The request body, which must be a JSON object. Anything else is the caller's mistake (400), not a server fault.
 * The caller was checked before the body arrived; if the guard left a re-check on the request, it is asked again now
 * that the body is in, so a token revoked or a login ended while the body was arriving gets nothing (401).
 */
export async function jsonObject(c: Context<any>): Promise<any> {
  const b: unknown = await c.req.json().catch(() => null);
  const recheck = c.get('recheck') as (() => string | null) | undefined;
  const refused = recheck?.();
  if (refused) throw new HttpError(401, refused);
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'The request was not valid JSON. Send a JSON object.');
  return b;
}

/** The wait left on a lockout, rounded up to whole minutes: "1 minute", "4 minutes". */
export function minutesLeft(seconds: number): string {
  const n = Math.ceil(seconds / 60);
  return n === 1 ? '1 minute' : `${n} minutes`;
}
