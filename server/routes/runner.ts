// The runner protocol (docs/ARCHITECTURE.md section 2): `/api/runner/*`. A machine's own token reaches these and
// nothing else; the guard refuses every other login and token. Only `join` is open, because it is how the token is made.
import type { Hono } from 'hono';
import { HttpError, jsonObject, recheckCaller } from '../http/errors.ts';
import type { Env, PublicTools } from '../http/guard.ts';
import { isPrivateIp } from '../auth.ts';
import { parseClaim, parseHeartbeat, parseHello, parseJoin } from '../../shared/runner-api.ts';
import type { ClaimResponse, EventsResponse, FinishRequest, HeartbeatResponse, LogResponse } from '../../shared/runner-api.ts';
import { claimWork } from '../engine/claim.ts';
import type { EngineContext } from '../engine/context.ts';
import { hello, heartbeat, machineOfToken, registerMachine, spendJoinCode } from '../engine/machines.ts';
import { appendLog, finishWork, storeEvents } from '../engine/report.ts';

const joinKey = (ip: string) => `join:${ip}`;
const WRONG_CODE = 'This join code is not valid. It may have been used already, or it is older than 10 minutes. Make a new one with "Add a machine".';

/** The one runner route that needs no token. Registered before the login check (see GuardOptions.publicRoutes). */
export function runnerJoinRoute(app: Hono<Env>, ctx: EngineContext, tools: PublicTools) {
  app.post('/api/runner/join', async (c) => {
    const ip = tools.clientIp(c);
    // The token it returns is a secret: never over plain http from outside the home network.
    if (!tools.isHttps(c) && !isPrivateIp(ip)) return c.json({ error: 'A machine can only join over HTTPS when it is not on your home network. Use the https:// address of VibMngr.' }, 403);
    const wait = tools.limiter.retryAfter(joinKey(ip));
    if (wait) return c.json({ error: `Too many wrong join codes came from this address. Try again in ${Math.ceil(wait / 60)} minute(s).` }, 429);
    const body = parseJoin(await jsonObject(c));
    if (!body.ok) throw new HttpError(400, body.problem);
    if (!spendJoinCode(ctx.db, body.value.code, ctx.now())) {
      tools.limiter.fail(joinKey(ip));
      return c.json({ error: WRONG_CODE }, 401);
    }
    tools.limiter.ok(joinKey(ip));
    const made = registerMachine(ctx.db, body.value, ctx.now());
    ctx.publish({ topic: 'machines' });
    return c.json(made, 201);
  });
}

export function runnerRoutes(app: Hono<Env>, ctx: EngineContext) {
  /** The machine this request's token belongs to. */
  const machine = (c: { get(k: 'tokenId'): string }): string => {
    const id = machineOfToken(ctx.db, c.get('tokenId'));
    if (!id) throw new HttpError(403, 'This token does not belong to a machine.');
    return id;
  };

  app.post('/api/runner/hello', async (c) => {
    const id = machine(c);
    const body = parseHello(await jsonObject(c));
    if (!body.ok) throw new HttpError(400, body.problem);
    const { response, stateChanged } = hello(ctx.db, id, body.value, ctx.now(), ctx.leaseMs);
    if (stateChanged) ctx.publish({ topic: 'machines' });
    return c.json(response);
  });

  app.post('/api/runner/heartbeat', async (c) => {
    const id = machine(c);
    const body = parseHeartbeat(await jsonObject(c));
    if (!body.ok) throw new HttpError(400, body.problem);
    const { commands, stateChanged } = heartbeat(ctx.db, id, body.value.running, ctx.now(), ctx.leaseMs);
    if (stateChanged) ctx.publish({ topic: 'machines' });
    return c.json({ commands } satisfies HeartbeatResponse);
  });

  app.post('/api/runner/claim', async (c) => {
    const id = machine(c);
    const body = parseClaim(await jsonObject(c));
    if (!body.ok) throw new HttpError(400, body.problem);
    return c.json({ job: claimWork(ctx, id, body.value) } satisfies ClaimResponse);
  });

  app.post('/api/runner/jobs/:id/events', async (c) => {
    const id = machine(c);
    const body = await jsonObject(c);
    if (!Array.isArray(body.events) || body.events.length > 500) throw new HttpError(400, 'Send "events" as a list of at most 500.');
    return c.json({ ok: true, stored: storeEvents(ctx, id, c.req.param('id'), body.events) } satisfies EventsResponse);
  });

  app.put('/api/runner/jobs/:id/log', async (c) => {
    const id = machine(c);
    const offset = Number(c.req.query('offset') ?? '0');
    const piece = Buffer.from(await c.req.arrayBuffer());
    recheckCaller(c); // the machine's token may have been revoked while the piece was arriving
    const size = appendLog(ctx, id, c.req.param('id'), offset, piece);
    return c.json({ ok: true, size } satisfies LogResponse);
  });

  app.post('/api/runner/jobs/:id/finish', async (c) => {
    const id = machine(c);
    const body = await jsonObject(c) as FinishRequest;
    return c.json(finishWork(ctx, id, c.req.param('id'), body));
  });
}
