// Reading a project for its setup, in the engine (the checked half is roles/setup.ts). One reading is one role job with no
// task and no person: it names its AI provider itself, as a round of the start talk does (start-job.ts). Nothing else is
// stored: what the owner sees is read from the project's newest read job, and making one starts and fills in nothing.
// claim.ts hands the job out. It never moves to another machine: asking again while it waits makes it anew. One that
// still waits when the project's address, main branch or computer changes is taken away, so nothing is paid for code the
// project no longer points at. None is made in its place: only the owner asks for a reading.
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectRead } from '../../shared/project-read.ts';
import type { ReadPayload, RoleJobResult } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import type { EngineContext, Outbox } from './context.ts';
import { limitHold } from './hold.ts';
import { createJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { READ_SCHEMA, buildReadPrompt, readSetupSuggestions } from './roles/setup.ts';
import { machinesFor, placeFor, queuedWait } from './start-job.ts';
import type { WaitCodes } from './start-job.ts';

/** The most one reading may take and cost. */
export const READ_MAX_SECONDS = 300;
export const READ_MAX_USD = 0.5;

/** The jobs that read a project. */
export const READ_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='read'";

const READ_WAITS: WaitCodes = { machine: 'read_wait_machine', slots: 'read_wait_slots', pickup: 'read_wait_pickup' };

/** A job was queued, or none was: one already runs on a machine, or this is missing. */
export type ReadJobMade = { ok: true; jobId: string } | { ok: false; why: 'running' | 'machine' | 'provider' };

/**
 * Queues one reading of a project's code, in place of one that still waits (it never ran, and its machine may be away). A
 * project that names a machine is read only there, because its address may be a folder on that machine. Call inside a
 * transaction. The caller checks that the project is being set up and has an address.
 */
export function makeReadJob(ctx: EngineContext, ob: Outbox, projectId: string): ReadJobMade {
  const { db } = ctx;
  const row = db.prepare('SELECT id, key, name, repo_url, main_branch, machine_id FROM projects WHERE id=?').get(projectId) as
    (ReadPayload['project'] & { machine_id: string | null }) | undefined;
  if (!row) throw new Error('project read: there is no such project');
  if (db.prepare(`SELECT 1 FROM jobs WHERE project_id=? AND ${READ_JOBS} AND state='leased'`).get(projectId)) return { ok: false, why: 'running' };
  const { machine_id: own, ...project } = row;
  const machines = machinesFor(db, own).filter((id) => own === null || id === own);
  if (!machines.length) return { ok: false, why: 'machine' };
  const place = placeFor(ctx, machines);
  if (!place) return { ok: false, why: 'provider' };
  const { machineId, provider } = place;
  const payload: ReadPayload = {
    kind: 'role', role_name: 'read', person_id: null, provider_id: provider.id, project,
    prompt: buildReadPrompt({ name: project.name }), schema: READ_SCHEMA,
    role: { provider_kind: provider.kind, model: provider.model, tier: 'small', effort: 'low' },
    max_seconds: READ_MAX_SECONDS, max_usd: READ_MAX_USD,
  };
  db.prepare(`DELETE FROM jobs WHERE project_id=? AND ${READ_JOBS} AND state='queued'`).run(projectId);
  const jobId = createJob(db, { kind: 'role', projectId, machineId, payload }, ctx.now());
  ob.add('loops');
  return { ok: true, jobId };
}

/**
 * Takes away a project's queued reading when it is for another address or main branch than the project has now, or for
 * another computer than the one the project names. One a computer has taken, and an ended one, stay: they carry the cost.
 * Call inside the transaction that changes the project.
 */
export function dropStaleRead(db: DatabaseSync, projectId: string): void {
  db.prepare(`DELETE FROM jobs WHERE project_id=? AND ${READ_JOBS} AND state='queued' AND EXISTS (SELECT 1 FROM projects p WHERE p.id=jobs.project_id
    AND (p.repo_url IS NOT json_extract(jobs.payload,'$.project.repo_url') OR p.main_branch IS NOT json_extract(jobs.payload,'$.project.main_branch')
      OR (p.machine_id IS NOT NULL AND p.machine_id IS NOT jobs.machine_id)))`).run(projectId);
}

type Outcome = Pick<ProjectRead, 'state' | 'found' | 'failure'>;

const at = (state: ProjectRead['state']): Outcome => ({ state, found: null, failure: null });

function failed(code: WordCode, params: WordParams = {}): Outcome {
  const { tech, plain } = words(code, params);
  return { ...at('failed'), failure: { code, tech, plain } };
}

/** What has become of one reading. A model's answer is checked here, each time it is read. */
function outcomeOf(job: JobRow): Outcome {
  if (job.state === 'queued') return at('waiting');
  if (job.state === 'leased') return at('reading');
  if (job.state === 'lost') return failed('read_lost');
  const result = (job.result ? JSON.parse(job.result) : {}) as Partial<RoleJobResult> & { error?: string };
  const detail = (result.error ?? result.detail)?.slice(0, 500);
  if (job.state === 'failed') return failed('read_no_code', { detail });
  if (result.outcome === 'limit') {
    const { until } = limitHold(job.ended_at!, result.limit?.resets_at ?? null, result.limit?.window ?? null);
    return failed('read_limit', { window: result.limit?.window, until: timeOfDay(until) });
  }
  if (result.outcome === 'env_failed') return failed('read_machine', { detail });
  if (result.outcome !== 'ok') return failed('read_failed', { detail });
  const answer = readSetupSuggestions(result.answer);
  if (!answer.ok) return failed(answer.code);
  const { ok: _ok, ...found } = answer;
  return { ...at('done'), found };
}

/**
 * Where the reading of a project stands: its newest read job, and what all of them have cost. A reading of another address
 * than the project has now counts as none.
 */
export function projectRead(db: DatabaseSync, projectId: string): ProjectRead {
  const { usd } = db.prepare(`SELECT COALESCE(sum(cost_usd), 0) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${READ_JOBS})`)
    .get(projectId) as { usd: number };
  const job = db.prepare(`SELECT * FROM jobs WHERE project_id=? AND ${READ_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(projectId) as JobRow | undefined;
  const now = db.prepare('SELECT repo_url FROM projects WHERE id=?').get(projectId) as { repo_url: string | null } | undefined;
  if (!job || (JSON.parse(job.payload) as ReadPayload).project.repo_url !== now?.repo_url) return { ...at('none'), cost_usd: usd };
  const wait = job.state === 'queued' ? { wait: queuedWait(db, job, READ_WAITS) } : {};
  return { ...outcomeOf(job), ...wait, cost_usd: usd };
}
