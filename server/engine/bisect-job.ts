// Hands the bisect of a red Maintained main line to a machine: the job that finds the task that broke it. What the runner
// does with it is in runner/bisect.ts; this file only decides when one is made and what it carries.
import { randomUUID } from 'node:crypto';
import { parseExpect } from '../../shared/runner-api.ts';
import type { BisectPayload, CheckSpec, ProjectInfo } from '../../shared/runner-api.ts';
import { words } from '../../shared/words.ts';
import { bisectMoves } from './bisect-moves.ts';
import type { EngineContext, Outbox } from './context.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { readCheckConfig } from './payload.ts';

/** The most bisect jobs one red commit gets, in any state: a job that was lost is offered again, up to here. */
const MAX_BISECT_JOBS = 3;

interface RedBatch { sha: string; from_sha: string | null; failures: string }

/**
 * For each Maintained project on this machine whose loop is running and whose main line is red, with no whole-suite run
 * going: makes the bisect job of its latest red run for this machine, leases it and returns it. One red commit gets one
 * job that is queued, leased or done, and at most 3 jobs in all.
 */
export function takeBisect(ctx: EngineContext, ob: Outbox, machine: { id: string }): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const projects = db.prepare(`SELECT p.id, p.key, p.name, p.repo_url, p.main_branch, p.check_config FROM projects p JOIN loops l ON l.project_id = p.id
    WHERE l.state='running' AND p.machine_id=? AND p.stage='maintained' AND p.red_since IS NOT NULL ORDER BY p.key`).all(machine.id) as unknown as (ProjectInfo & { check_config: string })[];
  for (const p of projects) {
    if (db.prepare('SELECT 1 FROM batches WHERE project_id=? AND ended_at IS NULL').get(p.id)) continue;
    const batch = db.prepare("SELECT sha, from_sha, failures FROM batches WHERE project_id=? AND ended_at IS NOT NULL AND result='red' ORDER BY ended_at DESC, started_at DESC, rowid DESC LIMIT 1")
      .get(p.id) as RedBatch | undefined;
    if (!batch) continue;
    const jobs = db.prepare("SELECT state FROM jobs WHERE kind='bisect' AND project_id=? AND json_extract(payload, '$.red') = ?").all(p.id, batch.sha) as { state: string }[];
    if (jobs.some((j) => j.state === 'queued' || j.state === 'leased' || j.state === 'done')) continue;
    if (jobs.length >= MAX_BISECT_JOBS) {
      // Every job of this red commit was lost or failed and no more are made: say so once (takeBisect runs on every claim).
      if (!db.prepare("SELECT 1 FROM events WHERE project_id=? AND task_id IS NULL AND text_code='bisect_given_up' AND json_extract(data, '$.red') = ?").get(p.id, batch.sha)) {
        const text = words('bisect_given_up');
        db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by, data) VALUES (?,?,?,NULL,'system','red',?,?,?,'template',?)")
          .run(randomUUID(), now, p.id, text.code, text.tech, text.plain, JSON.stringify({ red: batch.sha }));
        ob.add('events', p.key);
      }
      continue;
    }
    const moves = batch.from_sha === null ? null : bisectMoves(db, p.id, batch.from_sha, batch.sha);
    let failures: { cmd: string; expect?: string }[] = [];
    try { const parsed = JSON.parse(batch.failures) as unknown; if (Array.isArray(parsed)) failures = parsed as typeof failures; } catch { /* no usable list */ }
    const config = readCheckConfig(p.check_config);
    const named = failures.filter((f) => f && typeof f.cmd === 'string' && f.cmd.trim());
    let checks: CheckSpec[] = [...new Map(named.map((f) => [f.cmd, { cmd: f.cmd, expect: f.expect && parseExpect(f.expect) ? f.expect : 'exit0' }])).values()];
    // The red run named no command to run: fall back to the project's whole-suite commands; with none, no job can run, so make none.
    if (checks.length === 0) checks = [...new Map(config.full.map((f) => [f.cmd, { cmd: f.cmd, expect: 'exit0' }])).values()];
    if (checks.length === 0) {
      // Nobody can look for the culprit: say so once for this red commit (takeBisect runs on every claim).
      if (!db.prepare("SELECT 1 FROM events WHERE project_id=? AND task_id IS NULL AND text_code='bisect_no_command' AND json_extract(data, '$.red') = ?").get(p.id, batch.sha)) {
        const text = words('bisect_no_command');
        db.prepare("INSERT INTO events (id, at, project_id, task_id, actor_kind, kind, text_code, text_tech, text_plain, text_plain_by, data) VALUES (?,?,?,NULL,'system','red',?,?,?,'template',?)")
          .run(randomUUID(), now, p.id, text.code, text.tech, text.plain, JSON.stringify({ red: batch.sha }));
        ob.add('events', p.key);
      }
      continue;
    }
    const payload: BisectPayload = {
      kind: 'bisect', project: { id: p.id, key: p.key, name: p.name, repo_url: p.repo_url, main_branch: p.main_branch },
      green: batch.from_sha, red: batch.sha, merged: (moves ?? []).map((m) => ({ task_id: m.taskId, from: m.from, sha: m.sha })),
      checks, timeout_s: config.timeout_s,
    };
    const id = createJob(db, { kind: 'bisect', projectId: p.id, machineId: machine.id, payload }, now);
    leaseJob(db, id, now, ctx.leaseMs);
    return getJob(db, id)!;
  }
  return null;
}
