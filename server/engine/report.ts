// What a runner reports about a job it holds: that it finished, the things that happened meanwhile, and its log.
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { FlowEvent } from '../../shared/flow.ts';
import { MAX_LOG_BYTES, MAX_LOG_CHUNK, SAFE_ID, parseEvent, parseResult } from '../../shared/runner-api.ts';
import type { BatchResult, BisectJobResult, BuildResult, ChecksResult, DeployJobResult, FinishRequest, FinishResponse, JobKind, MergeResult, ReviewResult, RoleJobResult, RunnerEvent } from '../../shared/runner-api.ts';
import type { WordParams } from '../../shared/words.ts';
import { RUNNER_PARSE_REFUSAL_CODES, RUNNER_REFUSAL_CODES, words } from '../../shared/words.ts';
import { HttpError } from '../http/errors.ts';
import { applyEvent, inTransaction } from './apply.ts';
import { finishBisect } from './bisect-finish.ts';
import { finishBatch } from './batch-job.ts';
import type { EngineContext, Outbox } from './context.ts';
import { finishGoals, sayIfUnsortedHold } from './goals-job.ts';
import { finishLead } from './lead-job.ts';
import { finishLook } from './look-job.ts';
import { finishJob, getJob } from './jobs.ts';
import { jobLogFile, jobLogFolder } from './log-folder.ts';
import { machineState } from './machines.ts';
import type { JobRow } from './jobs.ts';
import { finishPlainJob } from './plain-job.ts';
import { finishSplit } from './split.ts';
import { systemEvent } from './system-event.ts';
import { finishTriage } from './triage.ts';

/** The most one job's log may hold, and the most one request may add. */
export { MAX_LOG_BYTES, MAX_LOG_CHUNK };

/** A refusal with its word code: the plain wording is the message, the code and the technical wording travel along. */
function refusal(status: number, code: (typeof RUNNER_REFUSAL_CODES)[number] | (typeof RUNNER_PARSE_REFUSAL_CODES)[number], extra: Record<string, unknown> = {}, params: WordParams = {}): HttpError {
  const w = words(code, params);
  return new HttpError(status, w.plain, { ...extra, code, tech: w.tech });
}

/** The job, if it is this machine's. Any other machine gets the same answer as for a job that is not there. */
export function ownJob(db: DatabaseSync, machineId: string, jobId: string): JobRow {
  const job = SAFE_ID.test(jobId) ? getJob(db, jobId) : undefined;
  if (!job || job.machine_id !== machineId) throw refusal(404, 'runner_job_not_yours');
  return job;
}

function flowEvent(job: JobRow, result: unknown): FlowEvent {
  switch (job.kind) {
    case 'build': return { type: 'build_done', result: result as BuildResult };
    case 'checks': return { type: 'checks_done', result: result as ChecksResult };
    case 'review': return { type: 'review_done', result: result as ReviewResult };
    default: return { type: 'merge_done', result: result as MergeResult };
  }
}

/**
 * A release that is live starts the loop that waited for the first one, a new project's "Look after"
 * (server/engine/team.ts). Only a loop that still gives that reason starts, so one the owner started or paused is left
 * alone, and it happens once. Call in the transaction that ends the deploy job.
 */
function startAfterRelease(ctx: EngineContext, ob: Outbox, job: JobRow, result: DeployJobResult): void {
  if (result.outcome !== 'done') return;
  const state = result.state as { sha?: unknown; live?: unknown } | null;
  if (typeof state?.sha !== 'string' || !state.sha || state.live === false) return;
  const waiting = ctx.db.prepare("SELECT id, name, engineers_max FROM loops WHERE project_id=? AND state='stopped' AND state_reason_code='loop_waits_release' ORDER BY sort, id")
    .all(job.project_id) as { id: string; name: string; engineers_max: number }[];
  for (const loop of waiting) {
    const now = ctx.now();
    const w = words('loop_running', { max: loop.engineers_max });
    ctx.db.prepare("UPDATE loops SET state='running', state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template', started_at=? WHERE id=?")
      .run(w.code, w.tech, w.plain, now, loop.id);
    systemEvent(ctx.db, { at: now, projectId: job.project_id, taskId: null, kind: 'loop', text: words('loop_started_release', { loopName: loop.name }), data: { state: 'running' } });
    ob.add('loops');
  }
}

/**
 * A runner says it is done. The first finish ends the job and moves its task on, in one transaction; any later one
 * (a replay from the spool, a finish after the lease was lost) is ignored and answers `ignored: true`.
 */
export function finishWork(ctx: EngineContext, machineId: string, jobId: string, req: FinishRequest): FinishResponse {
  return inTransaction(ctx, (ob) => {
    const job = ownJob(ctx.db, machineId, jobId);
    if (job.state === 'queued') throw refusal(409, 'runner_job_not_handed');
    let state: 'done' | 'failed' = 'done';
    let result: object;
    let event: FlowEvent;
    if ('error' in req) {
      if (typeof req.error !== 'string') throw refusal(400, 'runner_error_not_text');
      state = 'failed'; result = { error: req.error.slice(0, 4000) }; event = { type: 'job_failed', error: req.error.slice(0, 500) };
    } else {
      const parsed = parseResult(job.kind as JobKind | 'role', req.result);
      if (!parsed.ok) throw refusal(400, 'runner_result_bad', {}, { problem: parsed.problem });
      result = parsed.value; event = flowEvent(job, parsed.value);
    }
    const { first } = finishJob(ctx.db, jobId, machineId, state, result, ctx.now());
    if (!first) return { ok: true, ignored: true };
    // A role job has no attempt: its own finish decides what its answer means, and it never reaches the flow's merge.
    // Triage, a split and planning from the goals are the product manager's; the lead's run, the planning and a look-around have
    // no task; a start, read, looks, mock or promises job's answer is only read when it is shown (start-job.ts, read-job.ts, looks-job.ts, mock-job.ts, promises-job.ts);
    // and a plain-words answer changes one text of one attempt (plain-job.ts). The payload says which one this was.
    if (job.kind === 'role') {
      // Its end changes who is at work on the Loop page.
      ob.add('loops');
      const done = 'error' in req ? { error: req.error } : { result: result as RoleJobResult };
      const role = (JSON.parse(job.payload) as { role_name?: string }).role_name;
      if (role === 'start' || role === 'read' || role === 'looks' || role === 'mock' || role === 'promises') ob.add('loops');
      else if (role === 'split') finishSplit(ctx, ob, job, done);
      else if (role === 'lead') finishLead(ctx, ob, job, done);
      else if (role === 'goals') finishGoals(ctx, ob, job, done);
      else if (role === 'look') finishLook(ctx, ob, job, done);
      else if (role === 'plain') finishPlainJob(ctx, ob, job, done);
      else {
        finishTriage(ctx, ob, job, done);
        sayIfUnsortedHold(ctx, ob, job);
      }
    }
    else if (job.kind === 'batch') finishBatch(ctx, ob, job, 'error' in req ? { error: req.error } : { result: result as BatchResult });
    else if (job.kind === 'bisect') finishBisect(ctx, ob, job, 'error' in req ? { error: req.error } : { result: result as BisectJobResult });
    else if (job.kind === 'deploy') { if (!('error' in req)) startAfterRelease(ctx, ob, job, result as DeployJobResult); }
    else if (job.task_id) applyEvent(ctx, ob, job.task_id, event, job.attempt_id);
    // The machine is `ready` again once its last job is done.
    const now = machineState(ctx.db, machineId);
    if (ctx.db.prepare("UPDATE machines SET state=? WHERE id=? AND state IN ('ready','running') AND state <> ?").run(now, machineId, now).changes) ob.add('machines');
    return { ok: true, ignored: false };
  });
}

/** Stores a batch of events. Each has its own id, which is the id of the row it makes, so a replay changes nothing. */
export function storeEvents(ctx: EngineContext, machineId: string, jobId: string, events: unknown[]): number {
  const { db } = ctx;
  const job = ownJob(db, machineId, jobId);
  const checked: RunnerEvent[] = [];
  for (const raw of events) {
    const p = parseEvent(raw);
    if (!p.ok) throw refusal(400, 'runner_event_bad', {}, { problem: p.problem });
    checked.push(p.value);
  }
  return inTransaction(ctx, (ob) => {
    // The person whose work it was: for a review or a role job the one its payload names, when they are still there; else the attempt's.
    const named = job.kind === 'review' || job.kind === 'role'
      ? db.prepare("SELECT p.id AS person_id FROM people p WHERE p.id = json_extract(?, '$.person_id')").get(job.payload) as { person_id: string } | undefined : undefined;
    const worker = named ?? (job.attempt_id ? db.prepare('SELECT person_id FROM attempts WHERE id=?').get(job.attempt_id) as { person_id: string | null } | undefined : undefined);
    const personId = worker?.person_id ?? null;
    // The run is kept under the provider the job was handed out with (claim.ts), which its payload names, while that one is
    // still there and of the run's kind: the person may have been moved since. A start, read, looks, mock, promises or plain-words job names its
    // own choice, not the person's, and the run is kept under that one or none. Else it is the person's own provider when it is
    // of the run's kind, else the oldest provider of the kind.
    const { provider_id: handed, role_name } = JSON.parse(job.payload) as { provider_id?: string; role_name?: string };
    const providerOf = (kind: string): { id: string } | undefined => {
      const named = db.prepare('SELECT id, kind FROM providers WHERE id=?').get(handed ?? null) as { id: string; kind: string } | undefined;
      if (role_name === 'start' || role_name === 'read' || role_name === 'looks' || role_name === 'mock' || role_name === 'promises' || role_name === 'plain' || named?.kind === kind) return named;
      return (db.prepare('SELECT v.id FROM people p JOIN providers v ON v.id = p.provider_id WHERE p.id=? AND v.kind=?').get(personId, kind)
        ?? db.prepare('SELECT id FROM providers WHERE kind=? ORDER BY created_at LIMIT 1').get(kind)) as { id: string } | undefined;
    };
    let stored = 0;
    for (const e of checked) {
      if (e.kind === 'model_run') {
        const d = e.data;
        const provider = d.provider_kind ? providerOf(d.provider_kind) : undefined;
        const added = Number(db.prepare(`INSERT OR IGNORE INTO model_runs (id, job_id, attempt_id, task_id, project_id, person_id, role, provider_id, model_id, effort, started_at, ended_at, cost_usd, cost_estimated, tokens_in, tokens_out, tokens_cache, state)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.id, job.id, job.attempt_id, job.task_id, job.project_id, personId, d.role, provider?.id ?? null, d.model_id, d.effort,
          d.started_at, d.ended_at, d.cost_usd, d.cost_estimated ? 1 : 0, d.tokens_in, d.tokens_out, d.tokens_cache, d.state).changes);
        stored += added;
        // The figures belong to the run: a replay of the run adds none. Without a provider row there is nowhere to keep them.
        if (added && provider) {
          for (const l of d.limits ?? []) db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run(provider.id, l.window, l.used_pct, l.resets_at ?? null, d.ended_at);
        }
      } else if (e.kind === 'check_run') {
        const d = e.data;
        stored += Number(db.prepare(`INSERT OR IGNORE INTO check_runs (id, job_id, attempt_id, layer, cmd, tree_sha, exit, ok, cached, flaky, queued_ms, duration_ms)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.id, job.id, job.attempt_id, d.layer, d.cmd, d.tree_sha, d.exit, d.ok ? 1 : 0, d.cached ? 1 : 0, d.flaky ? 1 : 0, d.queued_ms, d.duration_ms).changes);
      }
      // `progress` only shows the machine is alive. It is not kept.
    }
    if (stored > 0) ob.add('events');
    return stored;
  });
}

/**
 * Adds log text at `offset` (a byte count). The log only ever grows: text already there is skipped, so a replay changes
 * nothing, and an offset past the end is refused with the size the server holds, so the runner can send what is missing.
 */
export function appendLog(ctx: EngineContext, machineId: string, jobId: string, offset: number, body: Buffer): number {
  const job = ownJob(ctx.db, machineId, jobId);
  if (!ctx.dataDir) throw refusal(503, 'runner_log_no_place');
  if (!Number.isInteger(offset) || offset < 0) throw refusal(400, 'runner_log_bad_offset');
  if (body.length > MAX_LOG_CHUNK) throw refusal(413, 'runner_log_too_big');
  const file = jobLogFile(ctx.dataDir, job.id);
  const size = existsSync(file) ? statSync(file).size : 0;
  if (offset > size) throw refusal(409, 'runner_log_gap', { size });
  const fresh = body.subarray(Math.min(size - offset, body.length));
  if (fresh.length === 0) return size;
  if (size + fresh.length > MAX_LOG_BYTES) throw refusal(413, 'runner_log_full', { size });
  mkdirSync(jobLogFolder(ctx.dataDir, job.id), { recursive: true });
  appendFileSync(file, fresh);
  return size + fresh.length;
}
