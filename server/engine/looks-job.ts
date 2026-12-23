// "Choose a look" in the engine (the checked half is roles/looks.ts). One drawing is one role job with no task and no
// person: it names its AI provider itself and picks its machine as a round of the start talk does (start-job.ts). Nothing
// else is stored: what the owner sees is read from the project's newest looks job, and the choice is kept in that job's
// payload. A job names the round of the start talk it was drawn from, so screens for an older summary count as none and,
// while still waiting, are not handed out. Asking again while one waits makes it anew; it never moves on its own.
// While the newest job waits or has failed, the owner can go back to the finished one before it. The mock and the promises
// go back in the same way, with the helpers here.
import type { DatabaseSync } from 'node:sqlite';
import { LOOKS_MAX_SECONDS } from '../../shared/looks.ts';
import type { Looks } from '../../shared/looks.ts';
import type { LooksOpinion, LooksPayload, RoleJobResult } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import type { EngineContext, Outbox } from './context.ts';
import { limitHold } from './hold.ts';
import { createJob, getJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { LOOKS_SCHEMA, looksPrompt, readLooks } from './roles/looks.ts';
import { START_JOBS, START_SETTING_UP, machinesFor, placeFor, queuedWait, startTalk } from './start-job.ts';
import type { WaitCodes } from './start-job.ts';

/** The most one drawing may take (from shared/looks.ts) and cost. */
export { LOOKS_MAX_SECONDS };
export const LOOKS_MAX_USD = 1;

/** The jobs that draw example screens. */
export const LOOKS_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='looks'";

const LOOKS_WAITS: WaitCodes = { machine: 'looks_wait_machine', slots: 'looks_wait_slots', pickup: 'looks_wait_pickup' };

/** Leaves out the jobs that were set aside by going back. They ran, so they stay and their cost still counts. */
export const NOT_SET_ASIDE = "json_extract(payload,'$.set_aside') IS NULL";

/** A finished job that can be gone back to, and the jobs asked for after it, each of which waits or has failed. */
export interface Before { job: JobRow; newer: JobRow[] }

/**
 * Walks the jobs of one kind from the newest, past those that wait or failed (lost ones too), to the first other one. That
 * one is given when `stateOf` says it is 'done' and it is not the newest itself.
 */
export function jobBefore(db: DatabaseSync, projectId: string, jobs: string, stateOf: (job: JobRow) => string): Before | undefined {
  const all = db.prepare(`SELECT * FROM jobs WHERE project_id=? AND ${jobs} AND ${NOT_SET_ASIDE} ORDER BY created_at DESC, rowid DESC`)
    .all(projectId) as unknown as JobRow[];
  const newer: JobRow[] = [];
  for (const job of all) {
    const state = stateOf(job);
    if (state !== 'waiting' && state !== 'failed') return state === 'done' && newer.length ? { job, newer } : undefined;
    newer.push(job);
  }
  return undefined;
}

/** `back` in what a step shows: only while it waits or failed, the project is being set up and there is an earlier one. */
export const backMark = (state: string, settingUp: boolean, find: () => Before | undefined): { back?: true } =>
  settingUp && (state === 'waiting' || state === 'failed') && find() ? { back: true } : {};

/** What came of going back: it was done, or not because a computer works on that step or there is nothing to go back to. */
export type WentBack = 'back' | 'running' | 'nothing';

/**
 * Makes the job that `find` gives the newest one again. Of the newer jobs those that wait are deleted, as asking again does,
 * and those that ran are set aside. Call inside a transaction. The caller checks that the project is being set up.
 */
export function goBack(db: DatabaseSync, projectId: string, jobs: string, find: () => Before | undefined): WentBack {
  if (db.prepare(`SELECT 1 FROM jobs WHERE project_id=? AND ${jobs} AND state='leased'`).get(projectId)) return 'running';
  const before = find();
  if (!before) return 'nothing';
  for (const { id, state } of before.newer) {
    if (state === 'queued') db.prepare('DELETE FROM jobs WHERE id=?').run(id);
    else db.prepare("UPDATE jobs SET payload=json_set(payload,'$.set_aside',json('true')) WHERE id=?").run(id);
  }
  return 'back';
}

/** `talk_job` is the round of the start talk whose summary was drawn; `chosen` is the owner's choice. */
type Stored = LooksPayload & { talk_job: string; chosen?: number | null };

const stored = (job: JobRow): Stored => JSON.parse(job.payload) as Stored;

/** The job of the newest round of the start talk. */
const newestRound = (db: DatabaseSync, projectId: string): string | undefined =>
  (db.prepare(`SELECT id FROM jobs WHERE project_id=? AND ${START_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(projectId) as { id: string } | undefined)?.id;

/** The newest looks job of a project that was not set aside, unless it was drawn for an older round than the talk's newest one. */
export function currentLooksJob(db: DatabaseSync, projectId: string): JobRow | undefined {
  const job = db.prepare(`SELECT * FROM jobs WHERE project_id=? AND ${LOOKS_JOBS} AND ${NOT_SET_ASIDE} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(projectId) as JobRow | undefined;
  return job && stored(job).talk_job === newestRound(db, projectId) ? job : undefined;
}

/** The oldest queued drawing for this machine that would still be read, of a project that is being set up. */
export function queuedLooks(db: DatabaseSync, machineId: string): string | undefined {
  const queued = db.prepare(`SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND ${LOOKS_JOBS} AND ${START_SETTING_UP} ORDER BY created_at, rowid`)
    .all(machineId) as unknown as JobRow[];
  return queued.find((job) => stored(job).talk_job === newestRound(db, job.project_id))?.id;
}

type Outcome = Pick<Looks, 'state' | 'looks' | 'chosen' | 'failure'>;

const at = (state: Looks['state']): Outcome => ({ state, looks: [], chosen: null, failure: null });

function failed(code: WordCode, params: WordParams = {}): Outcome {
  const { tech, plain } = words(code, params);
  return { ...at('failed'), failure: { code, tech, plain } };
}

/** What has become of one drawing. A model's answer is checked here, each time it is read. */
function outcomeOf(job: JobRow): Outcome {
  if (job.state === 'queued') return at('waiting');
  if (job.state === 'leased') return at('drawing');
  if (job.state === 'lost') return failed('looks_lost');
  const result = (job.result ? JSON.parse(job.result) : {}) as Partial<RoleJobResult> & { error?: string };
  const detail = (result.error ?? result.detail)?.slice(0, 500);
  if (job.state === 'failed') return failed('looks_failed', { detail });
  if (result.outcome === 'limit') {
    const { until } = limitHold(job.ended_at!, result.limit?.resets_at ?? null, result.limit?.window ?? null);
    return failed('looks_limit', { window: result.limit?.window, until: timeOfDay(until) });
  }
  if (result.outcome === 'env_failed') return failed('looks_machine', { detail });
  if (result.outcome !== 'ok') return failed('looks_failed', { detail });
  const answer = readLooks(result.answer);
  if (!answer.ok) return failed(answer.code);
  return { ...at('done'), looks: answer.looks, chosen: stored(job).chosen ?? null };
}

/** The finished drawing of the newest round that the project's screens can go back to. */
export function looksBefore(db: DatabaseSync, projectId: string): Before | undefined {
  const before = jobBefore(db, projectId, LOOKS_JOBS, (job) => outcomeOf(job).state);
  return before && stored(before.job).talk_job === newestRound(db, projectId) ? before : undefined;
}

export const goBackToLooks = (db: DatabaseSync, projectId: string): WentBack =>
  goBack(db, projectId, LOOKS_JOBS, () => looksBefore(db, projectId));

/** Where the example screens of a project stand, and what every drawing has cost. */
export function projectLooks(db: DatabaseSync, projectId: string): Looks {
  const { usd } = db.prepare(`SELECT COALESCE(sum(cost_usd), 0) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${LOOKS_JOBS})`)
    .get(projectId) as { usd: number };
  const project = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(projectId) as { setup_state: string } | undefined;
  const settingUp = project?.setup_state === 'setting_up';
  const can_draw = settingUp && !!startTalk(db, projectId).summary;
  const job = currentLooksJob(db, projectId);
  if (!job) return { can_draw, ...at('none'), cost_usd: usd };
  const wait = job.state === 'queued' ? { wait: queuedWait(db, job, LOOKS_WAITS) } : {};
  const outcome = outcomeOf(job);
  return { can_draw, ...outcome, ...wait, ...backMark(outcome.state, settingUp, () => looksBefore(db, projectId)), cost_usd: usd };
}

/** A job was queued, or none was: one already runs on a machine, or this is missing. */
export type LooksJobMade = { ok: true; jobId: string } | { ok: false; why: 'summary' | 'running' | 'machine' | 'provider' };

/**
 * Queues one drawing of three example screens, in place of one that still waits. `opinion` is what the owner said about the
 * screens they saw. Without one, the words of a drawing that gave no screens are kept, so that asking again does not lose
 * them. Call inside a transaction. The caller checks that the project is being set up.
 */
export function makeLooksJob(ctx: EngineContext, ob: Outbox, projectId: string, opinion: LooksOpinion | null): LooksJobMade {
  const { db } = ctx;
  const { idea, answered, summary } = startTalk(db, projectId);
  if (!summary) return { ok: false, why: 'summary' };
  if (db.prepare(`SELECT 1 FROM jobs WHERE project_id=? AND ${LOOKS_JOBS} AND state='leased'`).get(projectId)) return { ok: false, why: 'running' };
  const row = db.prepare('SELECT id, key, name, repo_url, main_branch, machine_id FROM projects WHERE id=?').get(projectId) as
    (LooksPayload['project'] & { machine_id: string | null }) | undefined;
  if (!row) throw new Error('example screens: there is no such project');
  const { machine_id: own, ...project } = row;
  const machines = machinesFor(db, own);
  if (!machines.length) return { ok: false, why: 'machine' };
  const place = placeFor(ctx, machines);
  if (!place) return { ok: false, why: 'provider' };
  const { machineId, provider } = place;
  const before = currentLooksJob(db, projectId);
  const said = opinion ?? (before && outcomeOf(before).state !== 'done' ? stored(before).opinion : null);
  const payload: Stored = {
    kind: 'role', role_name: 'looks', person_id: null, provider_id: provider.id, project,
    prompt: looksPrompt({ idea, answered, summary, opinion: said }), schema: LOOKS_SCHEMA,
    role: { provider_kind: provider.kind, model: provider.model, tier: 'small', effort: 'low' },
    max_seconds: LOOKS_MAX_SECONDS, max_usd: LOOKS_MAX_USD, opinion: said, talk_job: newestRound(db, projectId)!,
  };
  db.prepare(`DELETE FROM jobs WHERE project_id=? AND ${LOOKS_JOBS} AND state='queued'`).run(projectId);
  const jobId = createJob(db, { kind: 'role', projectId, machineId, payload }, ctx.now());
  ob.add('loops');
  return { ok: true, jobId };
}

/** The choice kept in a looks job, or null when the job is gone. */
export function readChoice(db: DatabaseSync, jobId: string): { chosen: number | null } | null {
  const job = getJob(db, jobId);
  return job ? { chosen: stored(job).chosen ?? null } : null;
}

export function writeChoice(db: DatabaseSync, jobId: string, chosen: number | null): void {
  db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify({ ...stored(getJob(db, jobId)!), chosen }), jobId);
}
