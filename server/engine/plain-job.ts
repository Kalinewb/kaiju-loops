// The plain-words job in the engine (docs/ARCHITECTURE.md, plain and technical text): after a failed try a small model says
// in plain words what went wrong. plain.ts holds the prompt and judges the answer; this file makes and finishes the job.
// claim.ts hands it out, last of all. It has no task and no attempt of its own: hold.ts reads the limits of an attempt's own
// jobs, and a limit here must not make the task wait. The attempt is named only in the payload, and only its plain text
// ever changes. One job is made for an attempt, ever.
import type { PlainPayload, RoleJobResult } from '../../shared/runner-api.ts';
import type { EngineContext, Outbox } from './context.ts';
import type { WorkProvider } from './hold.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { PLAIN_SCHEMA, applyPlain, buildPlainPrompt } from './plain.ts';
import { hasWorkLoop } from './project-loops.ts';
import { readSampleMarker } from './sample-projects.ts';
import { providerFor, sampleMachines } from './start-job.ts';
import { pmPerson } from './triage.ts';

/** The most one rewrite may take and cost. */
export const PLAIN_MAX_SECONDS = 60;
export const PLAIN_MAX_USD = 0.05;
/** A try that ended longer ago than this keeps its template text. */
export const PLAIN_MAX_AGE_MS = 24 * 3_600_000;

/** The plain-words jobs. */
export const PLAIN_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='plain'";

type Candidate = PlainPayload['project'] & { attempt_id: string; loop_id: string; fail_tech: string; fail_plain: string };

/**
 * Makes the plain-words job for the newest failed try on this machine that still has its template text, and leases it to the
 * machine at once. `held` says whether work of this provider must wait for a usage limit or for the project's pace; a try of
 * such a loop is passed over. Returns null, having written nothing, when there is nothing to rewrite or nobody to ask.
 */
export function startPlainJob(ctx: EngineContext, machineId: string, held: (loopId: string, work: WorkProvider) => boolean): JobRow | null {
  const { db } = ctx;
  if (sampleMachines(db)(machineId)) return null;
  if (db.prepare(`SELECT 1 FROM jobs WHERE machine_id=? AND ${PLAIN_JOBS} AND state IN ('queued','leased')`).get(machineId)) return null;
  const now = ctx.now();
  const tries = db.prepare(`SELECT a.id AS attempt_id, coalesce(a.loop_id, p.id) AS loop_id, a.fail_tech, a.fail_plain, p.id, p.key, p.name, p.repo_url, p.main_branch
    FROM attempts a JOIN tasks t ON t.id = a.task_id JOIN projects p ON p.id = t.project_id
    WHERE p.machine_id=? AND ${hasWorkLoop('p.id', "'running','stopping'")} AND a.ended_at >= ?
      AND a.fail_code IN ('review_blocked','build_failed','env_failed') AND a.fail_plain_by='template'
      AND a.n = (SELECT max(n) FROM attempts WHERE task_id=a.task_id)
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE project_id=p.id AND ${PLAIN_JOBS} AND json_extract(payload,'$.attempt_id')=a.id)
    ORDER BY a.ended_at DESC, a.rowid DESC`).all(machineId, now - PLAIN_MAX_AGE_MS) as unknown as Candidate[];
  if (!tries.length) return null;
  const provider = providerFor(ctx, machineId);
  if (!provider) return null;
  const sample = new Set(readSampleMarker(db)?.projects);
  const next = tries.find((c) => !sample.has(c.id) && !held(c.loop_id, provider));
  if (!next) return null;
  const { attempt_id, loop_id: _loop, fail_tech, fail_plain, ...project } = next;
  const payload: PlainPayload = {
    kind: 'role', role_name: 'plain', person_id: pmPerson(db, project.id).id, provider_id: provider.id, project, attempt_id,
    prompt: buildPlainPrompt(fail_tech, fail_plain), schema: PLAIN_SCHEMA,
    role: { provider_kind: provider.kind, model: provider.model, tier: 'small', effort: 'low' },
    max_seconds: PLAIN_MAX_SECONDS, max_usd: PLAIN_MAX_USD,
  };
  const id = createJob(db, { kind: 'role', projectId: project.id, machineId, payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  return getJob(db, id)!;
}

type Done = { result: RoleJobResult } | { error: string };

/**
 * A plain-words job ended, or was lost. A good answer replaces the attempt's plain text; anything else marks it 'fallback'
 * and leaves the words as they were. A text that is no longer the template's is not touched. Call inside the transaction
 * that ended the job.
 */
export function finishPlainJob(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  const { db } = ctx;
  const { attempt_id } = JSON.parse(job.payload) as PlainPayload;
  const attempt = db.prepare('SELECT fail_plain_by FROM attempts WHERE id=?').get(attempt_id) as { fail_plain_by: string | null } | undefined;
  if (attempt?.fail_plain_by !== 'template') return;
  const answer = 'result' in done && done.result.outcome === 'ok' ? done.result.answer : undefined;
  if (!applyPlain(db, 'attempts', attempt_id, answer)) return;
  const { key } = db.prepare('SELECT key FROM projects WHERE id=?').get(job.project_id) as { key: string };
  ob.add('tasks', key);
}
