// A machine, a project, a running loop and one ready task, in a test database. The engine's own functions are called
// directly with a fixed clock, so what happens over time is exact.
import type { DatabaseSync } from 'node:sqlite';
import { engineContext } from '../../server/engine/context.ts';
import type { EngineContext } from '../../server/engine/context.ts';
import { createJoinCode, registerMachine, spendJoinCode } from '../../server/engine/machines.ts';
import { providerHolds } from '../../server/engine/hold.ts';
import type { StreamMessage } from '../../shared/api.ts';

export const T0 = Date.parse('2026-12-20T10:00:00Z');

export interface Clock { now: number; tick(ms?: number): number }
export const clock = (start = T0): Clock => ({ now: start, tick(ms = 1000) { this.now += ms; return this.now; } });

export function makeCtx(db: DatabaseSync, c: Clock, dataDir = ''): EngineContext & { seen: StreamMessage[] } {
  const seen: StreamMessage[] = [];
  return { ...engineContext({ db, dataDir, now: () => c.now, publish: (m) => { seen.push(m); } }), seen };
}

/** Joins a machine the way a runner does, without HTTP. */
export function joinMachine(db: DatabaseSync, name = 'Laptop', now = T0) {
  const { code } = createJoinCode(db, now);
  assertSpent(spendJoinCode(db, code, now));
  return registerMachine(db, { code, name }, now);
}
function assertSpent(ok: boolean) { if (!ok) throw new Error('join code was not accepted'); }

export interface SeedOptions {
  repoUrl?: string | null; projectStage?: 'prototype' | 'development' | 'maintained'; maxAttempts?: number; engineersMax?: number;
  checks?: { cmd: string; expect: string }[]; body?: string; files?: string[]; loop?: boolean;
}

export function seedProject(db: DatabaseSync, machineId: string, o: SeedOptions = {}) {
  db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES (?,?,?,?,?,?,?)')
    .run('p1', 'N', 'Notch', o.repoUrl ?? null, machineId, o.projectStage ?? 'development', T0);
  if (o.loop !== false) db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p1','running',?,?)").run(o.maxAttempts ?? 3, o.engineersMax ?? 2);
  addTask(db, 'N-1', 1, o);
  return { projectId: 'p1', taskId: 'N-1' };
}

export function addTask(db: DatabaseSync, id: string, seq: number, o: Pick<SeedOptions, 'checks' | 'body' | 'files'> & { title?: string; stage?: string; priority?: string; kind?: string } = {}) {
  db.prepare('INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, 'p1', seq, o.title ?? `Task ${id}`, o.body ?? '', o.stage ?? 'ready', T0, o.priority ?? 'medium', o.kind ?? 'feature',
      JSON.stringify(o.checks ?? [{ cmd: 'test -f built.txt', expect: 'exit0' }]), JSON.stringify(o.files ?? []), T0, T0);
}

export const one = <T = Record<string, unknown>>(db: DatabaseSync, sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T;
export const all = <T = Record<string, unknown>>(db: DatabaseSync, sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];

/** Until when a machine holds a provider (a limit reset), or undefined when it is free at `now`. */
export const heldUntil = (db: DatabaseSync, machineId: string, kind: string | null, now: number) => providerHolds(db, machineId, now).find((h) => h.provider === kind)?.until;
