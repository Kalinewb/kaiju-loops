// The runner protocol (docs/ARCHITECTURE.md section 2): `/api/runner/*`. A machine's own token reaches these and
// nothing else; the guard refuses every other login and token. Only `join` is open, because it is how the token is made.
import { resolve } from 'node:path';
import type { Hono } from 'hono';
import { jsonObject, recheckCaller } from '../http/errors.ts';
import type { Env, PublicTools } from '../http/guard.ts';
import { refusal } from '../http/refusal.ts';
import { isPrivateIp } from '../auth.ts';
import { MAX_EVENTS, parseClaim, parseHeartbeat, parseHello, parseJoin, parseWorktrees } from '../../shared/runner-api.ts';
import type { ClaimResponse, EventsResponse, FinishRequest, HeartbeatResponse, HelloResponse, LogResponse, WorktreesResponse } from '../../shared/runner-api.ts';
import { claimWork } from '../engine/claim.ts';
import type { EngineContext } from '../engine/context.ts';
import { endedAttempts, hello, heartbeat, keepLeftovers, machineOfToken, registerMachine, spendJoinCode } from '../engine/machines.ts';
import { appendLog, finishWork, storeEvents } from '../engine/report.ts';

const joinKey = (ip: string) => `join:${ip}`;

/** The one runner route that needs no token. Registered before the login check (see GuardOptions.publicRoutes). */
export function runnerJoinRoute(app: Hono<Env>, ctx: EngineContext, tools: PublicTools) {
  app.post('/api/runner/join', async (c) => {
    const ip = tools.clientIp(c);
    // The token it returns is a secret: never over plain http from outside the home network.
    if (!tools.isHttps(c) && !isPrivateIp(ip)) throw refusal(403, 'runner_join_needs_https');
    const wait = tools.limiter.retryAfter(joinKey(ip));
    if (wait) throw refusal(429, 'runner_join_too_many', { minutes: Math.ceil(wait / 60) });
    const body = parseJoin(await jsonObject(c));
    if (!body.ok) throw refusal(400, 'runner_join_bad_body', { problem: body.problem });
    if (!spendJoinCode(ctx.db, body.value.code, ctx.now())) {
      tools.limiter.fail(joinKey(ip));
      throw refusal(401, 'runner_join_wrong_code');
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
    if (!id) throw refusal(403, 'runner_token_no_machine');
    return id;
  };

  // The data folder holds the login, the database and the AI keys: a runner on this computer must keep its agents out.
  const dataFolder = () => (ctx.dataDir ? { data_folder: resolve(ctx.dataDir) } : {});

  app.post('/api/runner/hello', async (c) => {
    const id = machine(c);
    const body = parseHello(await jsonObject(c));
    if (!body.ok) throw refusal(400, 'runner_hello_bad_body', { problem: body.problem });
    const { response, stateChanged, versionChanged } = hello(ctx.db, id, body.value, ctx.now(), ctx.leaseMs);
    // A new version too: the notice about an older computer goes from an open page once it is updated.
    if (stateChanged || versionChanged) ctx.publish({ topic: 'machines' });
    return c.json({ ...response, ...dataFolder() } satisfies HelloResponse);
  });

  app.post('/api/runner/heartbeat', async (c) => {
    const id = machine(c);
    const body = parseHeartbeat(await jsonObject(c));
    if (!body.ok) throw refusal(400, 'runner_heartbeat_bad_body', { problem: body.problem });
    const { commands, slots, stateChanged } = heartbeat(ctx.db, id, body.value.running, ctx.now(), ctx.leaseMs);
    if (stateChanged) ctx.publish({ topic: 'machines' });
    return c.json({ commands, ...slots } satisfies HeartbeatResponse);
  });

  // Which of the worktrees the machine still has are of attempts that are over (a task stopped or dropped while its change
  // waited for a review): it keeps their commits and removes the files. It may also say which it cannot remove.
  app.post('/api/runner/worktrees', async (c) => {
    const id = machine(c);
    const body = parseWorktrees(await jsonObject(c));
    if (!body.ok) throw refusal(400, 'runner_worktrees_bad_body', { problem: body.problem });
    if (body.value.stuck && keepLeftovers(ctx.db, id, body.value.stuck)) ctx.publish({ topic: 'machines' });
    return c.json({ discard: endedAttempts(ctx.db, id, body.value.kept) } satisfies WorktreesResponse);
  });

  app.post('/api/runner/claim', async (c) => {
    const id = machine(c);
    const body = parseClaim(await jsonObject(c));
    if (!body.ok) throw refusal(400, 'runner_claim_bad_body', { problem: body.problem });
    const job = claimWork(ctx, id, body.value);
    // Said with each job too: the folder can move while the server is stopped, with no failed call to bring a new hello.
    return c.json({ job, ...(job ? dataFolder() : {}) } satisfies ClaimResponse);
  });

  app.post('/api/runner/jobs/:id/events', async (c) => {
    const id = machine(c);
    const body = await jsonObject(c);
    if (!Array.isArray(body.events) || body.events.length > MAX_EVENTS) throw refusal(400, 'runner_events_bad_list');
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
