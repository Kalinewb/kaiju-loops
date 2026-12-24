// The machines routes ("Where the loops run"): GET lists the machines, POST /join-code makes the one-time line that adds one.
// The join code writes no undo line: it expires by itself after 10 minutes and works once, so there is nothing to put back.
// Only the code's hash is stored (createJoinCode). Full tokens and the owner alone may make one (server/auth.ts, OWNER_ONLY).
import type { Hono } from 'hono';
import { SLOT_REFUSAL_CODE, isSlotCount } from '../../shared/machines.ts';
import type { JoinCodeAnswer, MachineEntry, MachineSettings, MachineState, MachinesAnswer } from '../../shared/machines.ts';
import { parseWorktrees, sandboxReport } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import type { EngineContext } from '../engine/context.ts';
import { createJoinCode, leftoversKey, sandboxKey } from '../engine/machines.ts';
import type { Env } from '../http/guard.ts';
import { sampleMachines } from '../engine/start-job.ts';
import { servedCodeMark } from './runner-package.ts';
import { jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row as ChangeRow } from '../changes.ts';
import { transaction } from '../db.ts';
import type { DatabaseSync } from 'node:sqlite';

interface Row { id: string; name: string; version: string | null; state: MachineState; cores: number | null; mem_mb: number | null; last_seen_at: number | null; engineer_slots: number; test_slots: number }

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

/**
 * Says that a computer runs older code than this server hands out: the version it sent carries another mark, or none.
 * Nothing when it has sent no version, or when this server's own mark is not known.
 */
function outdated(version: string | null, mark: string | null): MachineEntry['outdated'] {
  if (!version || !mark || version.split('+')[1] === mark) return undefined;
  return words('machine_outdated', { version, mark });
}

/** What the computer's last hello said it cannot do to keep the AI in. A stored value that cannot be read says nothing. */
function limits(db: DatabaseSync, id: string): MachineEntry['limits'] {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(sandboxKey(id)) as { value: string } | undefined;
  if (!row) return undefined;
  let stored: unknown;
  try { stored = JSON.parse(row.value); } catch { return undefined; }
  const report = sandboxReport(stored);
  return report && report.state !== 'on' ? words(`machine_sandbox_${report.state}`, { tech: report.tech }) : undefined;
}

/** The ended attempts the computer says it cannot clear away. A stored value that cannot be read says nothing. */
function leftovers(db: DatabaseSync, id: string): MachineEntry['leftovers'] {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(leftoversKey(id)) as { value: string } | undefined;
  if (!row) return undefined;
  let stored: unknown;
  try { stored = JSON.parse(row.value); } catch { return undefined; }
  const read = parseWorktrees({ kept: stored });
  if (!read.ok || !read.value.kept.length) return undefined;
  const attempts = read.value.kept.map((k) => `${k.project}/${k.task_id}-a${k.n}`);
  return words('machine_leftovers', { count: attempts.length, attempts: attempts.join(', ') });
}

const readMachine = (db: DatabaseSync, id: string): ChangeRow | null => {
  const row = db.prepare('SELECT name, engineer_slots, test_slots FROM machines WHERE id=?').get(id) as ChangeRow | undefined;
  return row ? { ...row } : null;
};

// A machine is never deleted by an Undo: writing back a machine that is gone is refused.
registerUndoable('machines', {
  topic: 'loops',
  read: readMachine,
  write(db, id, row) {
    if (row === null || !readMachine(db, id)) throw refusal(409, 'restore_need_gone');
    db.prepare('UPDATE machines SET name=?, engineer_slots=?, test_slots=? WHERE id=?').run(row.name as string, row.engineer_slots as number, row.test_slots as number, id);
  },
});

export function machineRoutes(app: Hono<Env>, ctx: EngineContext): void {
  const { db } = ctx;
  const servedMark = servedCodeMark();

  app.get('/api/machines', async (c) => {
    const mark = await servedMark();
    const isSample = sampleMachines(db);
    const rows = db.prepare('SELECT id, name, version, state, cores, mem_mb, last_seen_at, engineer_slots, test_slots FROM machines ORDER BY name COLLATE NOCASE, id').all() as unknown as Row[];
    const projects = db.prepare('SELECT machine_id, name FROM projects WHERE machine_id IS NOT NULL ORDER BY name COLLATE NOCASE, id').all() as { machine_id: string; name: string }[];
    const machines: MachineEntry[] = rows.map((r) => ({
      id: r.id, name: r.name, state: r.state, status: words(`machine_${r.state}`),
      detail: sizeLine(r.cores, r.mem_mb),
      runs: projects.filter((p) => p.machine_id === r.id).map((p) => p.name),
      lastSeenAt: r.last_seen_at, engineerSlots: r.engineer_slots, testSlots: r.test_slots,
      outdated: isSample(r.id) ? undefined : outdated(r.version, mark),
      limits: isSample(r.id) ? undefined : limits(db, r.id),
      leftovers: isSample(r.id) ? undefined : leftovers(db, r.id),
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

  app.patch('/api/machines/:id', async (c) => {
    const id = c.req.param('id');
    const body = await jsonObject(c);
    if (!readMachine(db, id)) throw refusal(404, 'refusal_machine_gone');
    const keys = ['name', 'engineer_slots', 'test_slots'].filter((k) => k in body);
    if (!keys.length) throw refusal(400, 'machine_change_empty');
    const given: Record<string, string | number> = {};
    if ('name' in body) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) throw refusal(400, 'machine_name_empty');
      if ([...name].length > 60) throw refusal(400, 'machine_name_long');
      given.name = name;
    }
    for (const k of ['engineer_slots', 'test_slots'] as const) {
      if (!(k in body)) continue;
      if (!isSlotCount(body[k])) throw refusal(400, SLOT_REFUSAL_CODE[k]);
      given[k] = body[k] as number;
    }
    const { answer, changeId } = transaction(db, () => {
      const before = readMachine(db, id);
      if (!before) throw refusal(404, 'refusal_machine_gone');
      const next = { ...before, ...given };
      const view = (r: ChangeRow): MachineSettings => ({ id, name: r.name as string, engineerSlots: r.engineer_slots as number, testSlots: r.test_slots as number });
      if (['name', 'engineer_slots', 'test_slots'].every((k) => next[k] === before[k])) return { answer: view(before), changeId: null };
      db.prepare('UPDATE machines SET name=?, engineer_slots=?, test_slots=? WHERE id=?').run(next.name as string, next.engineer_slots as number, next.test_slots as number, id);
      const after = readMachine(db, id);
      const changeId = record(db, { actor: c.get('actor'), via: c.get('via'), table: 'machines', rowId: id, before, after });
      return { answer: view(after as ChangeRow), changeId };
    });
    if (changeId) {
      ctx.publish({ topic: 'loops' });
      c.header('X-Change-Id', changeId);
    }
    return c.json(answer);
  });
}
