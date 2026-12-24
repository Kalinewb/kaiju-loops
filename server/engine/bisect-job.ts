// Hands the bisect of a red Maintained main line to a machine: the job that finds the task that broke it. What the runner
// does with it is in runner/bisect.ts; this file only decides when one is made and what it carries.
import { parseExpect } from '../../shared/runner-api.ts';
import type { BisectPayload, CheckSpec, ProjectInfo } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import { bisectMoves } from './bisect-moves.ts';
import type { EngineContext, Outbox } from './context.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { readCheckConfig, withInstall } from './payload.ts';
import { systemEvent, systemEventOnce } from './system-event.ts';
import { hasWorkLoop } from './project-loops.ts';

/** The most bisect jobs one red commit gets, in any state: a job that gave no answer is followed by another, up to here. */
const MAX_BISECT_JOBS = 3;

/** How long after a search with no answer the next one waits, so a short outage does not use up every job. */
const BISECT_REST_MS = 30 * 60 * 1000;

interface RedBatch { sha: string; from_sha: string | null; failures: string }

interface PastJob { id: string; state: string; result: string | null; ended_at: number | null }

/**
 * Whether a finished job's search never got an answer: it was not run, it ended on tests or an install that could not
 * run ('could_not_run'), or it was broken off by a fault of the computer or the network ('error', for example a fetch that
 * failed). Only the last step counts; every other ending, 'push_failed' among them, is an answer. A job with no stored
 * result, or one that cannot be read, counts as answered.
 */
function couldNotRun(job: PastJob): boolean {
  if (job.state !== 'done' || job.result === null) return false;
  try {
    const r = JSON.parse(job.result) as { outcome?: unknown; outcomes?: unknown } | null;
    if (r?.outcome === 'not_run') return true;
    const last = Array.isArray(r?.outcomes) ? r.outcomes.at(-1) as { code?: unknown } | null | undefined : undefined;
    return last?.code === 'could_not_run' || last?.code === 'error';
  } catch { return false; }
}

/**
 * For each Maintained project on this machine whose loop is running and whose main line is red, with no whole-suite run
 * going: makes the bisect job of its latest red run for this machine, leases it and returns it. One red commit has at most
 * one job queued or leased, and at most 3 jobs in all. A done job that answered ends the search. A lost or failed job is
 * followed by the next one at once, a done job with no answer (not run, or a last step 'could_not_run' or 'error') only
 * 30 minutes after it ended, and the project's story says once when that is.
 */
export function takeBisect(ctx: EngineContext, ob: Outbox, machine: { id: string }): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const projects = db.prepare(`SELECT p.id, p.key, p.name, p.repo_url, p.main_branch, p.check_config FROM projects p
    WHERE p.machine_id=? AND ${hasWorkLoop('p.id')} AND p.stage='maintained' AND p.red_since IS NOT NULL ORDER BY p.key`).all(machine.id) as unknown as (ProjectInfo & { check_config: string })[];
  for (const p of projects) {
    if (db.prepare('SELECT 1 FROM batches WHERE project_id=? AND ended_at IS NULL').get(p.id)) continue;
    const batch = db.prepare("SELECT sha, from_sha, failures FROM batches WHERE project_id=? AND ended_at IS NOT NULL AND result='red' ORDER BY ended_at DESC, started_at DESC, rowid DESC LIMIT 1")
      .get(p.id) as RedBatch | undefined;
    if (!batch) continue;
    const jobs = db.prepare("SELECT id, state, result, ended_at FROM jobs WHERE kind='bisect' AND project_id=? AND json_extract(payload, '$.red') = ?").all(p.id, batch.sha) as unknown as PastJob[];
    if (jobs.some((j) => j.state === 'queued' || j.state === 'leased' || (j.state === 'done' && !couldNotRun(j)))) continue;
    if (jobs.length >= MAX_BISECT_JOBS) {
      // No job of this red commit gave an answer and no more are made: say so once (takeBisect runs on every claim).
      if (systemEventOnce(db, { at: now, projectId: p.id, kind: 'red', text: words('bisect_given_up'), data: {}, oncePerRed: batch.sha })) ob.add('events', p.key);
      continue;
    }
    const resting = jobs.filter((j) => couldNotRun(j) && j.ended_at !== null && now < j.ended_at + BISECT_REST_MS).sort((a, b) => b.ended_at! - a.ended_at!)[0];
    if (resting) {
      // Say that another search is coming, once for each search without an answer. The key is not 'job_id': finishBisect
      // reads an event with that key as the end of the job.
      if (!db.prepare("SELECT 1 FROM events WHERE project_id=? AND task_id IS NULL AND text_code='bisect_again' AND json_extract(data, '$.after_job') = ?").get(p.id, resting.id)) {
        systemEvent(db, { at: now, projectId: p.id, taskId: null, kind: 'red', text: words('bisect_again', { next: timeOfDay(resting.ended_at! + BISECT_REST_MS) }), data: { after_job: resting.id } });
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
      if (systemEventOnce(db, { at: now, projectId: p.id, kind: 'red', text: words('bisect_no_command'), data: {}, oncePerRed: batch.sha })) ob.add('events', p.key);
      continue;
    }
    const payload: BisectPayload = {
      kind: 'bisect', project: { id: p.id, key: p.key, name: p.name, repo_url: p.repo_url, main_branch: p.main_branch },
      green: batch.from_sha, red: batch.sha, merged: (moves ?? []).map((m) => ({ task_id: m.taskId, from: m.from, sha: m.sha })),
      checks, timeout_s: config.timeout_s, ...withInstall(p.check_config),
    };
    const id = createJob(db, { kind: 'bisect', projectId: p.id, machineId: machine.id, payload }, now);
    leaseJob(db, id, now, ctx.leaseMs);
    return getJob(db, id)!;
  }
  return null;
}
