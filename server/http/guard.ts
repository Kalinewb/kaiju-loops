// Everything that decides who may talk to the API: security headers, the cross-site block, login, logout,
// the access-token check (with its bad-token limiter), change-password, and the tokens routes.
// Lifted from Kaiju Planner's server/app.ts. What each token level may call is decided in one place: tokenMay() in auth.ts.
import { Hono } from 'hono';
import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Auth, ApiTokens, LoginLimiter, PasswordChangedError, isPrivateIp, MIN_PASSWORD, PERSON_SCOPES, tokenMay, scopeNeeded } from '../auth.ts';
import { BUSY_WORDS, isBusy } from '../db.ts';
import { HttpError, jsonObject, minutesLeft } from './errors.ts';
import { refusal as wordRefusal } from './refusal.ts';
import type { TOKEN_REFUSAL_CODES } from '../../shared/words.ts';

/** What the guard tells every later route about the request. */
/** A refusal of a token route: the plain wording is the message; the code and the technical wording travel with it. */
function tokenRefusal(status: number, code: (typeof TOKEN_REFUSAL_CODES)[number], params?: Record<string, string>): HttpError {
  return wordRefusal(status, code, params);
}

export interface Env {
  Variables: {
    /** `owner` for a signed-in browser, otherwise the token's level. */
    scope: string;
    /** "owner" (you, in the app) or "token". Goes into the undo log. */
    actor: string;
    /** "login", or the token's name and level. Goes into the undo log. */
    via: string;
    /** The request came with an access token. */
    agent: boolean;
    tokenId: string;
    tokenName: string;
    /**
     * Asks again whether the caller is still allowed, once a body has arrived (`jsonObject` does it): the words of the
     * refusal, or null when all is well. Set by the login check; a request that skipped it (login, a machine joining)
     * has none.
     */
    recheck?: () => string | null;
  };
}

export interface GuardOptions {
  db: DatabaseSync;
  auth: Auth;
  trustProxy?: boolean;        // trust forwarded headers from everyone (tests only)
  trustedProxies?: string[];   // trust forwarded headers only when the connection comes from one of these addresses
  limiter?: LoginLimiter;
  version?: string;            // shown by /api/health
  commit?: string;             // the code commit that is running, shown by /api/health
  /** Routes that need no login (like login itself). They are registered after the headers and the cross-site block, before the login check. */
  publicRoutes?: (app: Hono<Env>, tools: PublicTools) => void;
}

/** What a route without a login may use from the guard. */
export interface PublicTools {
  limiter: LoginLimiter;
  clientIp: (c: Context<any>) => string;
  isHttps: (c: Context<any>) => boolean;
}

export const COOKIE = 'vibmngr_session';
const tokenPwKey = (id: string) => `pw-token:${id}`; // wrong current passwords sent with one token
const ipPwKey = (ip: string) => `pw-ip:${ip}`;       // ... and from one address, whatever the token
// Wrong current passwords sent from one signed-in browser, keyed by a hash of its login cookie (never the cookie itself,
// so the limiter's memory holds nothing that could log anyone in). A stolen login cannot guess the password freely.
const sessionPwKey = (cookie: string) => `pw-session:${createHash('sha256').update(cookie).digest('hex')}`;
const badTokenKey = (ip: string) => `bad-token:${ip}`; // unknown or revoked tokens from one address (the login counts on the bare address)
// An address that sends no unknown or revoked token for this long has its bad-token count forgotten, so one old,
// stopped mistake does not make the next lockout longer. Only the bad-token count fades; the login counts do not.
const BAD_TOKEN_QUIET_MS = 24 * 60 * 60_000;
// Wrong current passwords sent with a token: each token has 5 free tries, like login. The address has 15, looser
// than login's 5 on purpose: several agents usually share one address, and each already has its own 5, so a cap of 5
// would let one mistaken agent lock every other agent out of the password. The 15 still holds however many tokens
// are made: every wrong try from the address counts, fresh tokens included, and past 15 the lockout doubles up to
// one hour, as login's does.
const TOKEN_PW_FREE = 5;
const ADDRESS_PW_FREE = 15;
const SESSION_PW_FREE = 5; // wrong current passwords from one signed-in browser, like the login page

/** Why a token was refused, and what to do next. */
function refusal(scope: string, method: string, path: string): string {
  if (scope === 'runner') return 'This token belongs to a machine, so it can only be used for the machine\'s own jobs. Nothing was changed.';
  const need = scopeNeeded(method, path);
  const what = need === 'runner' ? 'This address is for machines that run jobs, and only a machine\'s own token can use it.'
    : need === 'operate' ? 'Changing things needs an "operate" token.'
    : need === 'read' ? 'Looking at things needs a "read" token.'
    : 'Changing the password, access tokens, backups, settings and AI providers needs a "full" token.';
  return `This token cannot do that. It has the "${scope}" power level and this needs "${need}". ${what} You can make a stronger token in the app, or do it in the app yourself.`;
}

export function createGuard(app: Hono<Env>, o: GuardOptions) {
  const { db, auth } = o;
  const limiter = o.limiter ?? new LoginLimiter();
  // When each address last sent an unknown or revoked token (counted or refused), by its bad-token key. Every try
  // moves the key to the end, so the map stays oldest first and the stale ones are cut from the front.
  const badTokenSeen = new Map<string, number>();
  const noteBadToken = (key: string) => {
    const now = limiter.now();
    const stale = (seen: number) => now - seen >= BAD_TOKEN_QUIET_MS;
    for (const [k, seen] of badTokenSeen) { // forget every address that has been quiet for a day, so neither map grows without limit
      if (!stale(seen)) break;
      limiter.ok(k); badTokenSeen.delete(k);
    }
    const seen = badTokenSeen.get(key); // in case the clock went backwards and the order is off
    if (seen !== undefined && stale(seen)) limiter.ok(key);
    badTokenSeen.delete(key); badTokenSeen.set(key, now); // this try restarts the quiet day, refused or not
  };
  const tokens = new ApiTokens(db);
  // Which sign-in made each access token, by token id: the hashed login key (sessionPwKey), never the login cookie.
  // A token made by a token gets the same sign-in. Wrong current passwords sent with the token also count against that
  // sign-in, so a signed-in browser cannot win extra guesses by making tokens. Kept in memory like the limiter itself.
  const tokenSignIn = new Map<string, string>();

  const socketIp = (c: Context<any>): string => {
    try { return (getConnInfo(c).remote.address ?? 'unknown').replace(/^::ffff:/, ''); } catch { return 'unknown'; }
  };
  // Forwarded headers (who really connected, was it HTTPS) are only believed from a proxy you named.
  // Otherwise anyone could type them in and dodge the login limits.
  const trusts = (c: Context<any>) => !!o.trustProxy || (o.trustedProxies ?? []).includes(socketIp(c));
  const clientIp = (c: Context<any>): string => {
    if (trusts(c)) {
      const xff = c.req.header('x-forwarded-for');
      if (xff) return xff.split(',').pop()!.trim(); // last entry = added by our proxy; earlier ones can be forged by the client
    }
    return socketIp(c);
  };
  const isHttps = (c: Context<any>) => (trusts(c) ? c.req.header('x-forwarded-proto')?.split(',')[0].trim() === 'https' : new URL(c.req.url).protocol === 'https:');

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'same-origin');
    c.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
    if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
    // The browser must check these on every load, so a new deploy replaces the installed app's files.
    else if (c.req.path === '/sw.js' || c.req.path === '/manifest.webmanifest') c.header('Cache-Control', 'no-cache');
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message, ...err.extra }, err.status as 400);
    if (isBusy(err)) return c.json({ error: BUSY_WORDS }, 503);
    console.error(err);
    return c.json({ error: 'Something went wrong on the server. If it keeps happening, ask whoever set up VibMngr to check the server log.' }, 500);
  });

  // ---------- public status (no login; nothing but version and commit) ----------
  app.get('/api/health', (c) => c.json({ ok: true, version: o.version ?? 'unknown', commit: o.commit ?? 'unknown' }));

  // Block cross-site writes
  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin');
      if (origin) {
        const host = (trusts(c) && c.req.header('x-forwarded-host')) || c.req.header('host');
        // "Origin: null" (a sandboxed page, a local file, a redirect) or an Origin that is not a web address says
        // nothing about where the request came from, so it is refused like another site, not left to fail as a server fault.
        let from = '';
        try { from = new URL(origin).host; } catch { /* unreadable: refused below */ }
        if (!from || from !== host) return c.json({ error: 'Blocked: this request came from another website, so it was refused and nothing was changed. Use VibMngr at its own address, or use an access token.' }, 403);
      }
    }
    await next();
  });

  // ---------- auth ----------
  app.get('/api/auth/status', (c) => c.json({
    passwordSet: auth.hasPassword(),
    loggedIn: auth.validSession(getCookie(c, COOKIE)),
    minPassword: MIN_PASSWORD,
  }));

  app.post('/api/auth/login', async (c) => {
    if (!auth.hasPassword()) return c.json({ error: 'No password has been set yet. Run the set-password command on the server.' }, 503);
    const ip = clientIp(c);
    if (!isHttps(c) && !isPrivateIp(ip))
      return c.json({ error: 'Login is only allowed over HTTPS when you are not on your home network. Open VibMngr at its https:// address, or connect from your home network, then log in again.' }, 403);
    const wait = limiter.retryAfter(ip);
    if (wait) return c.json({ error: `Too many wrong passwords. Try again in ${minutesLeft(wait)}.` }, 429);
    const body = await jsonObject(c);
    const wrong = () => { limiter.fail(ip); return c.json({ error: 'Wrong password.' }, 401); };
    const matched = typeof body.password === 'string' ? auth.match(body.password) : null;
    if (matched === null) return wrong();
    let session: ReturnType<Auth['createSession']>;
    // The login is made only while that password is still the stored one: the set-password command may have saved another.
    try { session = auth.whileStored(matched, () => auth.createSession()); }
    catch (e) { if (e instanceof PasswordChangedError) return wrong(); throw e; }
    limiter.ok(ip);
    const { token, maxAge } = session;
    setCookie(c, COOKIE, token, { httpOnly: true, sameSite: 'Strict', secure: isHttps(c), path: '/', maxAge });
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', (c) => {
    auth.destroy(getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  o.publicRoutes?.(app, { limiter, clientIp, isHttps });

  // The same words the login check below uses, so the early check and the late re-check cannot say different things.
  const BAD_TOKEN_WORDS = 'This access token is not valid. It may have been revoked or mistyped. Make a new one in the app.';
  const LOGIN_WORDS = 'Please log in.';
  /**
   * Whether the caller of this request is still allowed, asked again once the body is in: the caller was checked before
   * the body arrived, and a token revoked or a login ended in between must not still get its way. A token must verify
   * again and be the same token; a login must still be a valid session. Returns the words of the refusal, or null.
   * The login check below leaves this on the request as `recheck`, and `jsonObject` asks it after reading the body.
   */
  const whyNotAllowed = (c: Context<any>): string | null => {
    if (c.get('agent')) {
      const authz = c.req.header('authorization') ?? '';
      const tok = authz.startsWith('Bearer ') ? tokens.verify(authz.slice(7).trim()) : null;
      return !tok || tok.id !== c.get('tokenId') ? BAD_TOKEN_WORDS : null;
    }
    return auth.validSession(getCookie(c, COOKIE)) ? null : LOGIN_WORDS;
  };

  // Everything below needs a login
  app.use('/api/*', async (c, next) => {
    const authz = c.req.header('authorization');
    if (authz?.startsWith('Bearer ')) {
      // Access token. What each power level may call is decided in one place: tokenMay() in auth.ts.
      const ip = clientIp(c);
      if (!isHttps(c) && !isPrivateIp(ip)) return c.json({ error: 'Tokens are only accepted over HTTPS when you are not on your home network. Use the https:// address of VibMngr.' }, 403);
      // The token is checked first: a token that verifies is never refused by a lockout (256-bit tokens cannot be
      // guessed). Unknown tokens count on their own key, so they never lock the login, and wrong passwords never
      // lock tokens. A try refused while locked does not count, as at the login. After a quiet day the count is
      // forgotten; any unknown token, refused or not, starts that day again, so the limit holds while tries continue.
      const tok = tokens.verify(authz.slice(7).trim());
      if (!tok) {
        noteBadToken(badTokenKey(ip));
        const wait = limiter.retryAfter(badTokenKey(ip));
        if (wait) return c.json({ error: `Too many unknown or revoked access tokens came from this address, so they are refused for now. Try again in ${minutesLeft(wait)}. Check the token you used, or make a new one in the app.` }, 429);
        limiter.fail(badTokenKey(ip));
        return c.json({ error: BAD_TOKEN_WORDS }, 401);
      }
      const m = c.req.method; const path = c.req.path;
      if (!tokenMay(tok.scope, m, path)) return c.json({ error: refusal(tok.scope, m, path), needs_scope: scopeNeeded(m, path), token_scope: tok.scope }, 403);
      c.set('scope', tok.scope); c.set('actor', 'token'); c.set('via', `${tok.name} (${tok.scope} token)`);
      c.set('agent', true); c.set('tokenId', tok.id); c.set('tokenName', tok.name);
      c.set('recheck', () => whyNotAllowed(c));
      return next();
    }
    if (!auth.validSession(getCookie(c, COOKIE))) return c.json({ error: LOGIN_WORDS }, 401);
    // The machine routes are for a machine's own token only; nobody signed in to the app reaches them.
    if (/^\/api\/runner(\/|$)/.test(c.req.path)) return c.json({ error: 'This address is for machines that run jobs, and only a machine\'s own token can use it.' }, 403);
    c.set('scope', 'owner'); c.set('actor', 'owner'); c.set('via', 'login'); c.set('agent', false);
    c.set('recheck', () => whyNotAllowed(c));
    await next();
  });

  app.post('/api/auth/change-password', async (c) => {
    // jsonObject asks the caller's re-check once the body is in: a token revoked or a login ended meanwhile must not change the password.
    const b = await jsonObject(c);
    const agent = c.get('agent');
    // Wrong guesses through a token count against that token AND the address it comes from (see ADDRESS_PW_FREE).
    // New tokens therefore do not buy new guesses. A try refused here while locked does not count.
    const tokenKey = agent ? tokenPwKey(c.get('tokenId')) : '';
    const addressKey = agent ? ipPwKey(clientIp(c)) : '';
    // A signed-in browser counts on its own login: 5 free tries, then the same doubling lockout as the login page.
    // The middleware above has already checked that this cookie is a valid login.
    // A token's tries also count against the sign-in that made it (5 free tries in all, shared with that browser).
    const sessionKey = agent ? tokenSignIn.get(c.get('tokenId')) ?? '' : sessionPwKey(getCookie(c, COOKIE) ?? '');
    if (agent) {
      const wait = Math.max(limiter.retryAfter(tokenKey), limiter.retryAfter(addressKey)) || (sessionKey ? limiter.retryAfter(sessionKey) : 0);
      if (wait) return c.json({ error: `Too many wrong passwords. Try again in ${minutesLeft(wait)}.` }, 429);
    } else {
      const wait = limiter.retryAfter(sessionKey);
      if (wait) return c.json({ error: `Too many wrong passwords. Try again in ${minutesLeft(wait)}.` }, 429);
    }
    const wrong = () => {
      if (agent) { limiter.fail(tokenKey, TOKEN_PW_FREE); limiter.fail(addressKey, ADDRESS_PW_FREE, c.get('tokenId')); }
      if (sessionKey) limiter.fail(sessionKey, SESSION_PW_FREE);
      return c.json({ error: 'Your current password is wrong.' }, 401);
    };
    const matched = typeof b.current === 'string' ? auth.match(b.current) : null;
    if (matched === null) return wrong();
    // The right current password proves whoever sent it knows it: start this token and this address afresh, as a
    // right login does, and the sign-in that made this token. Other tokens keep their own counts. In a browser, only
    // this login's count is cleared.
    const startAfresh = () => {
      if (agent) { limiter.ok(tokenKey); limiter.ok(addressKey); }
      if (sessionKey) limiter.ok(sessionKey);
    };
    if (typeof b.next !== 'string' || b.next.length < MIN_PASSWORD) {
      startAfresh();
      return c.json({ error: `The new password must be at least ${MIN_PASSWORD} characters.` }, 400);
    }
    // A token gets no login and no cookie; you log in again with the new password. A browser's new login is saved
    // together with the password, and its cookie is set only once both are. Nothing is saved if the password that was
    // checked has been replaced meanwhile (the set-password command): that counts as a wrong current password.
    let session: ReturnType<Auth['createSession']> | undefined;
    try { session = auth.setPassword(b.next, agent ? undefined : () => auth.createSession(), matched); }
    catch (e) { if (e instanceof PasswordChangedError) return wrong(); throw e; }
    startAfresh();
    if (session) setCookie(c, COOKIE, session.token, { httpOnly: true, sameSite: 'Strict', secure: isHttps(c), path: '/', maxAge: session.maxAge });
    return c.json({ ok: true });
  });

  // Who is asking: lets a program see its own power level before it tries something. Never shows the token itself.
  app.get('/api/whoami', (c) => c.json(c.get('agent')
    ? { via: 'token', name: c.get('tokenName'), scope: c.get('scope') }
    : { via: 'login', name: 'You', scope: 'owner' }));

  // ---------- access tokens ----------
  app.get('/api/tokens', (c) => c.json(tokens.list()));
  // The lock checks for making a token, in one place: asked before the body is read and again after it, against the
  // state as it is then, so a lock that started while the body arrived still holds. Returns the refusal, or null.
  const tokenMakingLocked = (c: Context<any>): Response | null => {
    // A token locked out for guessing the password may not make fresh tokens to keep guessing with.
    // While the address is locked, every token here is also refused when two or more of the tokens that guessed from
    // this address are locked out right now: tokens are being used in turn to guess. A token that made one old typo,
    // or whose own lock has ended, does not count, so one token guessing alone (held by its own lock, which is always
    // at least as long as the address lock it caused) does not stop the other tokens here from creating tokens.
    // This is a second fence only: password tries from a locked address are refused whatever token sends them, so a
    // token created here buys no extra guesses either way.
    if (c.get('agent')) {
      const own = limiter.retryAfter(tokenPwKey(c.get('tokenId')));
      if (own) return c.json({ error: `This token is locked out after wrong passwords, so it cannot create tokens. Try again in ${minutesLeft(own)}.` }, 429);
      const addressKey = ipPwKey(clientIp(c));
      const lockedGuessers = limiter.sources(addressKey).filter((id) => limiter.retryAfter(tokenPwKey(id)) > 0).length;
      const shared = lockedGuessers > 1 ? limiter.retryAfter(addressKey) : 0;
      if (shared) return c.json({ error: `Too many wrong passwords came from this address with several tokens, so no token here can create tokens for now. Try again in ${minutesLeft(shared)}, or create it in the app.` }, 429);
      const signIn = tokenSignIn.get(c.get('tokenId'));
      const fromSignIn = signIn ? limiter.retryAfter(signIn) : 0;
      if (fromSignIn) return c.json({ error: `The login that made this token is locked out after wrong passwords, so this token cannot create tokens. Try again in ${minutesLeft(fromSignIn)}.` }, 429);
    } else {
      // A browser login locked out for guessing the current password may not make a token to keep guessing with.
      const own = limiter.retryAfter(sessionPwKey(getCookie(c, COOKIE) ?? ''));
      if (own) return c.json({ error: `This login is locked out after wrong passwords, so it cannot create tokens. Try again in ${minutesLeft(own)}.` }, 429);
    }
    return null;
  };
  app.post('/api/tokens', async (c) => {
    const lockedEarly = tokenMakingLocked(c);
    if (lockedEarly) return lockedEarly;
    const b = await jsonObject(c);
    // The body may have taken a while: jsonObject has checked the caller again; check the locks as they are now, before anything is made.
    const gone = tokenMakingLocked(c);
    if (gone) return gone;
    if ([b.name, b.scope].some((v) => v != null && typeof v !== 'string')) throw tokenRefusal(400, 'token_text_needed');
    const scope = b.scope ?? 'read';
    if (!(PERSON_SCOPES as readonly string[]).includes(scope)) throw tokenRefusal(400, 'token_bad_scope', { levels: PERSON_SCOPES.join(', ') });
    // The new token belongs to this browser's sign-in, or to the sign-in that made the token asking for it.
    const signIn = c.get('agent') ? tokenSignIn.get(c.get('tokenId')) : sessionPwKey(getCookie(c, COOKIE) ?? '');
    let made: ReturnType<ApiTokens['create']>;
    try { made = tokens.create(b.name ?? '', scope); } catch (e) { throw isBusy(e) ? e : new HttpError(400, (e as Error).message); }
    if (signIn) tokenSignIn.set(made.id, signIn);
    return c.json(made, 201);
  });
  app.delete('/api/tokens/:id', (c) => {
    // A full token may revoke other tokens, but not the one it is using: that would cut the program off halfway through
    // its work. You revoke it in the app (or with another full token).
    if (c.get('agent') && c.req.param('id') === c.get('tokenId')) throw tokenRefusal(409, 'token_revoke_self');
    tokens.revoke(c.req.param('id')); tokenSignIn.delete(c.req.param('id')); return c.json({ ok: true });
  });

  return { limiter, tokens, clientIp, isHttps };
}
