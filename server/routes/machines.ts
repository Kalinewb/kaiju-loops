// The machines routes ("Where the loops run"): GET lists the machines, POST /join-code makes the one-time line that adds one.
// The join code writes no undo line: it expires by itself after 10 minutes and works once, so there is nothing to put back.
// Only the code's hash is stored (createJoinCode). Full tokens and the owner alone may make one (server/auth.ts, OWNER_ONLY).
import type { Hono } from 'hono';
import type { JoinCodeAnswer, MachineEntry, MachineState, MachinesAnswer } from '../../shared/machines.ts';
import { words } from '../../shared/words.ts';
import type { EngineContext } from '../engine/context.ts';
import { createJoinCode } from '../engine/machines.ts';
import type { Env } from '../http/guard.ts';

interface Row { id: string; name: string; state: MachineState; cores: number | null; mem_mb: number | null; last_seen_at: number | null }

/** "8 cores, 16 GB", "8 cores", "16 GB", or null when the machine has not said. */
function sizeLine(cores: number | null, memMb: number | null): string | null {
  const parts: string[] = [];
  if (cores && cores > 0) parts.push(cores === 1 ? '1 core' : `${cores} cores`);
  if (memMb && memMb > 0) parts.push(`${Math.max(1, Math.round(memMb / 1024))} GB`);
  return parts.length ? parts.join(', ') : null;
}

/** A host name or IP address, or an IPv6 address in square brackets, with an optional port: nothing a shell would read as more. */
const SAFE_ADDRESS = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/** True only for a host name or IP address (or bracketed IPv6) with an optional port; a newline, even a trailing one, is refused. */
export function isSafeAddress(host: string): boolean { return SAFE_ADDRESS.test(host); }

export function machineRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;

  app.get('/api/machines', (c) => {
    const rows = db.prepare('SELECT id, name, state, cores, mem_mb, last_seen_at FROM machines ORDER BY name COLLATE NOCASE, id').all() as unknown as Row[];
    const projects = db.prepare('SELECT machine_id, name FROM projects WHERE machine_id IS NOT NULL ORDER BY name COLLATE NOCASE, id').all() as { machine_id: string; name: string }[];
    const machines: MachineEntry[] = rows.map((r) => ({
      id: r.id, name: r.name, state: r.state, status: words(`machine_${r.state}`),
      detail: sizeLine(r.cores, r.mem_mb),
      runs: projects.filter((p) => p.machine_id === r.id).map((p) => p.name),
      lastSeenAt: r.last_seen_at,
    }));
    const answer: MachinesAnswer = { machines };
    return c.json(answer);
  });

  app.post('/api/machines/join-code', (c) => {
    const host = c.req.header('x-forwarded-host')?.split(',')[0].trim() || c.req.header('host') || new URL(c.req.url).host;
    if (!isSafeAddress(host)) {
      const w = words('machine_join_address_refused');
      return c.json({ error: w.plain, code: w.code, tech: w.tech }, 400);
    }
    const { code, expiresAt } = createJoinCode(db, ctx.now());
    const proto = c.req.header('x-forwarded-proto')?.split(',')[0].trim() === 'https' ? 'https' : new URL(c.req.url).protocol.replace(':', '');
    const answer: JoinCodeAnswer = {
      code, expiresAt,
      command: `curl -fsSL ${proto}://${host}/install-runner.sh | VIBMNGR_JOIN_CODE=${code} VIBMNGR_SERVER=${proto}://${host} bash`,
      note: words('machine_join_note').plain,
    };
    return c.json(answer, 201);
  });
}
