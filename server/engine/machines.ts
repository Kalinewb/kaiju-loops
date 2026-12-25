// Machines: joining with a one-time code, saying hello, and the heartbeat that keeps a machine's jobs alive.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ApiTokens } from '../auth.ts';
import { transaction } from '../db.ts';
import { JOIN_CODE_MS } from '../../shared/machines.ts';
import { HEARTBEAT_SECONDS, LEASE_SECONDS, sandboxReport } from '../../shared/runner-api.ts';
import type { Command, HelloRequest, HelloResponse, JoinRequest, JoinResponse, DiscardAttempt, KeptAttempt, MachineSlots, SandboxReport } from '../../shared/runner-api.ts';
import { extendLeases, getJob } from './jobs.ts';
import { workingProvider } from './team.ts';

/** A join code works once, for JOIN_CODE_MS (defined in shared/machines.ts). */
export { JOIN_CODE_MS };
const KEY = 'join-code:';
const hash = (code: string) => createHash('sha256').update(code).digest('hex');

/**
 * Makes the code shown by "Add a machine". Only its hash is stored (in `settings`, as `join-code:<hash>` with the time
 * it expires), so a copy of the data cannot join a machine. Expired codes are swept away whenever a new one is made.
 */
export function createJoinCode(db: DatabaseSync, now: number = Date.now()): { code: string; expiresAt: number } {
  const code = `vmj_${randomBytes(24).toString('base64url')}`;
  const expiresAt = now + JOIN_CODE_MS;
  transaction(db, () => {
    for (const r of db.prepare("SELECT key, value FROM settings WHERE key LIKE 'join-code:%'").all() as { key: string; value: string }[]) {
      if (Number(r.value) < now) db.prepare('DELETE FROM settings WHERE key=?').run(r.key);
    }
    db.prepare('INSERT INTO settings (key, value) VALUES (?,?)').run(KEY + hash(code), String(expiresAt));
  });
  return { code, expiresAt };
}

/** Spends a code: true once, then never again; an expired code is spent too. */
export function spendJoinCode(db: DatabaseSync, code: string, now: number = Date.now()): boolean {
  return transaction(db, () => {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(KEY + hash(code)) as { value: string } | undefined;
    if (!row) return false;
    db.prepare('DELETE FROM settings WHERE key=?').run(KEY + hash(code));
    return Number(row.value) >= now;
  });
}

/** Trades a spent code for a machine and its token. The token is shown once; only its hash is kept. */
export function registerMachine(db: DatabaseSync, req: JoinRequest, now: number = Date.now()): JoinResponse {
  return transaction(db, () => {
    const id = randomUUID();
    db.prepare("INSERT INTO machines (id, name, cores, mem_mb, state, last_seen_at, version, os) VALUES (?,?,?,?,'offline',?,?,?)")
      .run(id, req.name, req.cores ?? null, req.mem_mb ?? null, now, req.version ?? null, req.os ?? null);
    const { token } = new ApiTokens(db).create(req.name, 'runner', id);
    return { machine_id: id, token };
  });
}

/** The machine a runner token belongs to. */
export function machineOfToken(db: DatabaseSync, tokenId: string): string | null {
  const r = db.prepare('SELECT machine_id FROM api_tokens WHERE id=?').get(tokenId) as { machine_id: string | null } | undefined;
  return r?.machine_id ?? null;
}

/** `running` while the machine holds a job, otherwise `ready`. */
export function machineState(db: DatabaseSync, machineId: string): 'ready' | 'running' {
  const n = (db.prepare("SELECT count(*) AS n FROM jobs WHERE machine_id=? AND state='leased'").get(machineId) as { n: number }).n;
  return n > 0 ? 'running' : 'ready';
}

/** The numbers of engineers and test runs saved for a machine, which its runner is told to go by. */
const savedSlots = (db: DatabaseSync, machineId: string): Required<MachineSlots> =>
  ({ ...(db.prepare('SELECT engineer_slots, test_slots FROM machines WHERE id=?').get(machineId) as Required<MachineSlots>) });

/**
 * The numbers each machine's last hello was answered with, until they change. A heartbeat says nothing about numbers the
 * machine already has. From the first change on, and after a server start, every heartbeat says them until the next
 * hello, so a lost answer or a change that was taken back leaves no runner with old ones.
 */
const toldAtHello = new WeakMap<DatabaseSync, Map<string, string>>();
const toldOn = (db: DatabaseSync): Map<string, string> => toldAtHello.get(db) ?? toldAtHello.set(db, new Map()).get(db)!;

/** The settings key that holds whether a provider kind can edit on a machine. */
export const editsKey = (machineId: string, kind: string): string => `provider_edits:${machineId}:${kind}`;

/** The settings key that holds what a machine last said about its sandbox. */
export const sandboxKey = (machineId: string): string => `machine_sandbox:${machineId}`;

/** What a machine's last hello said about its sandbox. Undefined when nothing is known: no report, or a stored value that cannot be read. */
export function sandboxOf(db: DatabaseSync, machineId: string): SandboxReport | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(sandboxKey(machineId)) as { value: string } | undefined;
  if (!row) return undefined;
  try { return sandboxReport(JSON.parse(row.value)); } catch { return undefined; }
}

/** The settings key that holds the ended attempts whose files a machine says it cannot remove. */
export const leftoversKey = (machineId: string): string => `machine_leftovers:${machineId}`;

/** Stores that list, or removes it when it is empty. True when this differs from before. */
export function keepLeftovers(db: DatabaseSync, machineId: string, stuck: KeptAttempt[]): boolean {
  const key = leftoversKey(machineId);
  const before = (db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined)?.value;
  const next = stuck.length ? JSON.stringify(stuck) : undefined;
  if (next === before) return false;
  if (next) db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, next);
  else db.prepare('DELETE FROM settings WHERE key=?').run(key);
  return true;
}

/** Stores the report, or removes it when the machine said nothing, for then nothing is known. True when this differs from before. */
function keepSandbox(db: DatabaseSync, machineId: string, report: HelloRequest['sandbox']): boolean {
  const key = sandboxKey(machineId);
  const before = (db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined)?.value;
  const next = report && JSON.stringify(report);
  if (next === before) return false;
  if (next) db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, next);
  else db.prepare('DELETE FROM settings WHERE key=?').run(key);
  return true;
}

/** The kinds a hello may create a provider for, and the plain name each gets. 'openai-compat' needs an address the owner gives. */
const PROVIDER_NAMES: Record<string, string> = { 'claude-code': 'Claude', 'codex-cli': 'Codex', 'gemini-cli': 'Gemini', opencode: 'OpenCode' };

/** Saves what the machine says about itself and its providers, and answers which of its jobs it may go on with. */
export function hello(db: DatabaseSync, machineId: string, req: HelloRequest, now: number, leaseMs: number): { response: HelloResponse; stateChanged: boolean; versionChanged: boolean } {
  return transaction(db, () => {
    const before = db.prepare('SELECT state, version FROM machines WHERE id=?').get(machineId) as { state: string; version: string | null };
    db.prepare('UPDATE machines SET cores=?, mem_mb=?, labels=?, version=?, os=?, last_seen_at=? WHERE id=?')
      .run(req.cores, req.mem_mb, JSON.stringify(req.labels ?? []), req.version, req.os, now, machineId);
    for (const p of req.providers) {
      // Whether this kind can change files, as this machine reports it. An older runner says nothing, and then nothing is known.
      if (typeof p.edits === 'boolean') db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(editsKey(machineId, p.kind), p.edits ? '1' : '0');
      // A kind the server has not met yet becomes a provider; an existing one is left as the owner has it.
      const name = Object.hasOwn(PROVIDER_NAMES, p.kind) ? PROVIDER_NAMES[p.kind] : undefined;
      if (name && !db.prepare('SELECT 1 FROM providers WHERE kind=?').get(p.kind)) {
        db.prepare("INSERT INTO providers (id, kind, name, models, base_url, created_at) VALUES (?,?,?,'[]',NULL,?)").run(randomUUID(), p.kind, name, now);
      }
      const row = db.prepare('SELECT id FROM providers WHERE kind=?').all(p.kind) as { id: string }[];
      for (const { id } of row) {
        db.prepare(`INSERT INTO machine_providers (machine_id, provider_id, ok, checked_at, note_tech, note_plain) VALUES (?,?,?,?,?,?)
          ON CONFLICT(machine_id, provider_id) DO UPDATE SET ok=excluded.ok, checked_at=excluded.checked_at, note_tech=excluded.note_tech, note_plain=excluded.note_plain`)
          .run(machineId, id, p.ok ? 1 : 0, now, p.tech, p.plain);
      }
    }
    // People still without a provider (a team made before any provider worked) get the one that works now.
    const working = workingProvider(db);
    if (working) db.prepare("UPDATE people SET provider_id=? WHERE provider_id IS NULL AND project_id NOT LIKE 'sample-%'").run(working);
    // A job it says it is running is its own while the lease still holds; anything else it must drop.
    const resume: string[] = [], discard: string[] = [];
    for (const { job_id } of req.in_flight) {
      const j = getJob(db, job_id);
      if (j && j.machine_id === machineId && j.state === 'leased') resume.push(job_id); else discard.push(job_id);
    }
    extendLeases(db, machineId, resume, now, leaseMs);
    const state = machineState(db, machineId);
    db.prepare('UPDATE machines SET state=? WHERE id=?').run(state, machineId);
    const sandboxChanged = keepSandbox(db, machineId, req.sandbox);
    // A runner that says hello is asked to say again what it cannot remove.
    const leftoversChanged = keepLeftovers(db, machineId, []);
    const slots = savedSlots(db, machineId);
    toldOn(db).set(machineId, JSON.stringify(slots));
    return { response: { machine_id: machineId, heartbeat_s: HEARTBEAT_SECONDS, lease_s: Math.round(leaseMs / 1000) || LEASE_SECONDS, resume, discard, ...slots }, stateChanged: before.state !== state || sandboxChanged || leftoversChanged, versionChanged: before.version !== req.version };
  });
}

/**
 * The worktrees to clear away: of the attempts the machine says it kept, those of its own that have ended. An attempt the
 * server does not know is left alone, so that nothing is removed on a guess.
 */
export function endedAttempts(db: DatabaseSync, machineId: string, kept: KeptAttempt[]): DiscardAttempt[] {
  const find = db.prepare(`SELECT p.main_branch FROM attempts a JOIN tasks t ON t.id = a.task_id JOIN projects p ON p.id = t.project_id
    WHERE t.id=? AND a.n=? AND p.key=? AND a.machine_id=? AND a.ended_at IS NOT NULL`);
  return kept.flatMap((k): DiscardAttempt[] => {
    const row = find.get(k.task_id, k.n, k.project, machineId) as { main_branch: string } | undefined;
    return row ? [{ project: { key: k.project, main_branch: row.main_branch }, task_id: k.task_id, n: k.n }] : [];
  });
}

/** Extends the leases of the jobs the machine is running and tells it to stop any that are no longer its own. */
export function heartbeat(db: DatabaseSync, machineId: string, running: string[], now: number, leaseMs: number): { commands: Command[]; slots: MachineSlots; stateChanged: boolean } {
  return transaction(db, () => {
    const before = (db.prepare('SELECT state FROM machines WHERE id=?').get(machineId) as { state: string }).state;
    const kept = new Set(extendLeases(db, machineId, running, now, leaseMs));
    const commands: Command[] = running.filter((id) => !kept.has(id)).map((id) => ({ type: 'stop', job_id: id, why: 'The server no longer holds this job for this machine, so it was handed back.' }));
    const state = machineState(db, machineId);
    db.prepare('UPDATE machines SET last_seen_at=?, state=? WHERE id=?').run(now, state, machineId);
    const slots = savedSlots(db, machineId);
    const known = toldOn(db).get(machineId) === JSON.stringify(slots);
    if (!known) toldOn(db).delete(machineId);
    return { commands, slots: known ? {} : slots, stateChanged: before !== state };
  });
}
