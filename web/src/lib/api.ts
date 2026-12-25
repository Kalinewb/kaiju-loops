// The fetch wrapper: one place that talks to /api, turns every failure into an ApiError with plain words, and tells
// connection.ts whether the server was reached. Lifted from Kaiju Planner's api.ts, with its types stripped.
import type { ApiProblem, Me, Words } from '../../../shared/api.ts';
import { words } from '../../../shared/words.ts';
import { connection } from './connection.ts';

const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";
/** What an ApiError says when the reply carried no words of the server's own. */
export const BAD_ANSWER = 'VibMngr did not answer properly. Wait a moment, then try again.';
/** How long a send with a limit waits for its whole answer. */
export const SEND_LIMIT_MS = 30_000;
/** How long a read (every GET) waits for its whole answer. It must stay below the 30 seconds (POLL_MS in stream.ts)
 *  after which the app asks for everything again while the live connection is down: otherwise each new read replaces
 *  the hung one just before it could end, and the reason never shows. */
export const READ_LIMIT_MS = 25_000;
/** What a send with a limit ends with when the answer did not come: the sentence for sent words, for a new password,
 *  or for another action. A send that names none has no limit. A read always has one; it ends with 'read_no_answer',
 *  unless the caller names one of these because the read is a step of an action (the setup asking what a lost one left). */
export type NoAnswer = 'send_no_answer' | 'action_no_answer' | 'password_no_answer';

/** The message is shown to people as it is, so it is always plain words. `status` 0 means the server was not reached. */
export class ApiError extends Error {
  status: number; body: Partial<ApiProblem> | undefined;
  constructor(status: number, body: unknown) {
    const text = (body as Partial<ApiProblem> | undefined)?.error;
    super(typeof text === 'string' && text ? text : BAD_ANSWER);
    this.status = status; this.body = body as Partial<ApiProblem> | undefined;
  }
}

/** Both wordings of a failed request. The technical one is the server's `tech`, or the plain sentence when it sent none.
 *  Anything that is not an ApiError is a reply that made no sense. */
export function bothWords(x: unknown): Pick<Words, 'plain' | 'tech'> {
  if (!(x instanceof ApiError)) return { plain: BAD_ANSWER, tech: BAD_ANSWER };
  const tech: unknown = (x.body as { tech?: unknown } | null | undefined)?.tech;
  return { plain: x.message, tech: typeof tech === 'string' && tech ? tech : x.message };
}

let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (f: () => void) => { onUnauthorized = f; };

let onLoggedOut: () => void = () => {};
/** Told when the owner logged out on purpose, which is not a login that ran out. */
export const setLoggedOutHandler = (f: () => void) => { onLoggedOut = f; };

/** Every successful change bumps this, so every list on screen reads again and nothing goes stale. */
export const mutations = { n: 0, subs: new Set<() => void>() };
let bumpTimer: ReturnType<typeof setTimeout> | undefined;
const tell = () => { clearTimeout(bumpTimer); bumpTimer = undefined; mutations.subs.forEach((f) => f()); };
const bump = () => { mutations.n++; clearTimeout(bumpTimer); bumpTimer = setTimeout(tell, 60); };
/** True from a change until the lists on screen have been told to read again. Screen tests wait for it. */
export const rereadDue = () => bumpTimer !== undefined;
/** Every list on screen reads again, at once: after logging in again, as what failed while logged out can be read now,
 *  and after a press that got no answer. There is nothing to wait for and group, unlike after a change. */
export const readAgain = () => { mutations.n++; tell(); };
/** Whether a request ended with 'action_no_answer'. It may have been done, so every list on screen then reads again. */
export function rereadIfUnanswered(x: unknown): boolean {
  const unanswered = x instanceof ApiError && (x.body as { code?: unknown } | undefined)?.code === 'action_no_answer';
  if (unanswered) readAgain();
  return unanswered;
}

/** The reply and its whole text. With a limit (`says` names its sentence), one that is not all there in time is given
 *  up on: the request is aborted, and whatever it brings later is ignored, also where the abort is. */
async function whole(url: string, init: RequestInit, says?: NoAnswer | 'read_no_answer', limit = SEND_LIMIT_MS): Promise<{ res: Response; raw: string }> {
  const abort = says === undefined ? undefined : new AbortController();
  const read = async () => { const res = await fetch(url, { ...init, signal: abort?.signal }); return { res, raw: await res.text() }; };
  if (says === undefined) return read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => {
      const w = words(says, { seconds: limit / 1000 });
      no(new ApiError(0, { error: w.plain, tech: w.tech, code: w.code })); // first, so the abort's own error comes second
      abort!.abort();
    }, limit);
  });
  try { return await Promise.race([read(), late]); } finally { clearTimeout(timer); }
}

/** One request. A dropped connection, or a reply that is not JSON (a proxy's error page), becomes an ApiError. */
async function send(method: string, url: string, body?: unknown, seen?: (headers: Headers) => void, says?: NoAnswer): Promise<unknown> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  let res: Response, raw: string;
  try {
    const init = { method, headers: text === undefined ? undefined : { 'content-type': 'application/json' }, body: text };
    ({ res, raw } = await (method === 'GET' ? whole(url, init, says ?? 'read_no_answer', READ_LIMIT_MS) : whole(url, init, says)));
  } catch (x) { connection.report(false); throw x instanceof ApiError ? x : new ApiError(0, { error: OFFLINE }); }
  let json: unknown;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = undefined; }
  // The server always answers in JSON, and from 502 up it names its error. Anything else there (an empty gateway
  // error, a proxy's page), or a "success" without data (a Wi-Fi sign-in page), came from something in between.
  connection.report(res.status >= 502 ? typeof (json as ApiProblem | undefined)?.error === 'string' : !res.ok || !!json);
  if (res.status === 401 && !url.startsWith('/api/auth/')) onUnauthorized();
  if (!res.ok) throw new ApiError(res.status, json);
  if (json === undefined) throw new ApiError(res.status, { error: BAD_ANSWER });
  if (method !== 'GET' && !url.startsWith('/api/auth/')) bump();
  seen?.(res.headers);
  return json;
}

/** A request under /api. `path` starts with a slash and has no /api in it. */
export const req = <T>(method: string, path: string, body?: unknown, says?: NoAnswer) => send(method, '/api' + path, body, undefined, says) as Promise<T>;
/** A read by its whole address (what resource.ts keys its cache by), for example "/api/now". */
export const getUrl = <T>(url: string) => send('GET', url) as Promise<T>;

/** A send with any method that also returns the id of the change it recorded (the X-Change-Id header), which is what Undo needs. */
export async function recorded<T>(method: string, path: string, body?: unknown, says?: NoAnswer): Promise<{ reply: T; changeId: string | undefined }> {
  let changeId: string | undefined;
  const reply = await send(method, '/api' + path, body, (h) => { changeId = h?.get('x-change-id') ?? undefined; }, says) as T;
  return { reply, changeId };
}

/** The three levels a person's access token can have (server/auth.ts decides what each may call). */
export type TokenLevel = 'read' | 'operate' | 'full';
/** One line of GET /api/tokens. The token itself is never in it. */
export interface AccessToken { id: string; name: string; scope: TokenLevel; created_at: number; last_used: number | null }
/** The answer to making a token: the only time the token can be read. */
export interface MadeToken { id: string; token: string; scope: TokenLevel }
export const TOKENS_URL = '/api/tokens';

export const api = {
  me: () => req<Me>('GET', '/me'),
  login: (password: string) => req<{ ok: true }>('POST', '/auth/login', { password }),
  logout: async () => { await req('POST', '/auth/logout', {}, 'action_no_answer'); onLoggedOut(); },
  changePassword: (current: string, next: string) => req('POST', '/auth/change-password', { current, next }, 'password_no_answer'),
  authStatus: () => req<{ passwordSet: boolean; loggedIn: boolean; minPassword: number }>('GET', '/auth/status'),
  makeToken: (name: string, scope: TokenLevel) => req<MadeToken>('POST', '/tokens', { name, scope }, 'action_no_answer'),
  removeToken: (id: string) => req<{ ok: true }>('DELETE', `/tokens/${encodeURIComponent(id)}`, undefined, 'action_no_answer'),
  sendIdea: (b: { text: string; project?: string }) => recorded<{ id: string; note?: Words }>('POST', '/ideas', b, 'send_no_answer'),
  sendFeedback: (b: { verdict: 'good' | 'bad'; about: { kind: 'last' | 'task' | 'screen'; id?: string; name?: string }; note?: string }, says: NoAnswer = 'send_no_answer') => recorded<unknown>('POST', '/feedback', b, says),
};
