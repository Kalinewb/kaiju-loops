// "Try the mock" in the engine (the machine's half is roles/mock.ts, the page shared/locked-mock.ts). One mock is one role
// job with no task and no person, made as a drawing of example screens is (looks-job.ts). Nothing else is stored: what the
// owner sees is read from the project's newest mock job, and what they keep or remove is kept in that job's payload. A job
// names the looks job and the look it was made from, so a mock of another look counts as none and, while still waiting, is
// not handed out. The page is built anew at each read, so nothing unchecked is ever sent. A job set aside by going back to
// an earlier mock (looks-job.ts) is not read as the newest.
import type { DatabaseSync } from 'node:sqlite';
import { lockedMock } from '../../shared/locked-mock.ts';
import type { MockAdded } from '../../shared/locked-mock.ts';
import type { Looks } from '../../shared/looks.ts';
import { MOCK_MAX_SECONDS } from '../../shared/mock.ts';
import type { MockState } from '../../shared/mock.ts';
import type { MockPayload, RoleJobResult } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import type { EngineContext, Outbox } from './context.ts';
import { limitHold } from './hold.ts';
import { createJob, getJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { NOT_SET_ASIDE, backMark, currentLooksJob, goBack, jobBefore, projectLooks } from './looks-job.ts';
import type { Before, WentBack } from './looks-job.ts';
import { modelFor } from './payload.ts';
import { MOCK_SCHEMA, mockPrompt, readMock } from './roles/mock.ts';
import { START_SETTING_UP, machinesFor, placeFor, queuedWait, startTalk } from './start-job.ts';
import type { WaitCodes } from './start-job.ts';

/** The most one mock may take (from shared/mock.ts) and cost. */
export { MOCK_MAX_SECONDS };
export const MOCK_MAX_USD = 2;

/** The jobs that make a mock. */
export const MOCK_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='mock'";

const MOCK_WAITS: WaitCodes = { machine: 'mock_wait_machine', slots: 'mock_wait_slots', pickup: 'mock_wait_pickup' };

/**
 * `talk_job` is the round of the start talk, `looks_job` and `look` the chosen look the mock was made from. `kept` and
 * `removed` are the added things of earlier mocks of that round, by their plain texts; `choices` is the owner's choice on
 * the parts of this mock. `earlier_choices` holds what the owner has chosen since on an entry of `kept` and `removed`, by
 * its place in the two put together; it is there from the first such choice on. `set_aside` is there once the owner went
 * back past this job.
 */
type Stored = MockPayload & {
  talk_job: string; looks_job: string; look: number;
  kept: string[]; removed: string[]; choices: Record<string, boolean>;
  earlier_choices?: Record<string, boolean | null>;
  set_aside?: true;
};

const stored = (job: JobRow): Stored => JSON.parse(job.payload) as Stored;

/** A part may be named like something every object has, so the choices are only ever read through a Map. */
const choicesOf = (job: JobRow) => new Map(Object.entries(stored(job).choices));

/**
 * What this job was told was kept and then removed, each as the owner has it now. The job's two lists never change, so a
 * place `n` in them always names the same thing.
 */
function earlierOf(job: JobRow): NonNullable<MockState['earlier']> {
  const { kept, removed, earlier_choices: later = {} } = stored(job);
  return [...kept, ...removed].map((text, n) => ({ n, text, kept: n in later ? later[n]! : n < kept.length }));
}

/**
 * The entries of `earlier` that are in the app now and were not when this mock was asked for, or the other way round: true
 * for one that is in now, by `earlier:<n>`. No part id holds a ":", so these never meet the parts in a list of choices. It
 * is empty without such a later choice.
 */
export function earlierChanged(job: JobRow, earlier: NonNullable<MockState['earlier']>): Record<string, boolean> {
  const wasIn = stored(job).kept.length; // the kept ones come first
  return Object.fromEntries(earlier.flatMap((e) => ((e.kept === true) === e.n < wasIn ? [] : [[`earlier:${e.n}`, e.kept === true] as const])));
}

interface Chosen { looksJob: string; talkJob: string; index: number; look: Looks['looks'][number] }

/** The look the owner chose for the newest round of the start talk. */
function chosenLook(db: DatabaseSync, projectId: string): Chosen | undefined {
  const view = projectLooks(db, projectId);
  if (view.state !== 'done' || view.chosen === null) return undefined;
  const job = currentLooksJob(db, projectId)!;
  const { talk_job } = JSON.parse(job.payload) as { talk_job: string };
  return { looksJob: job.id, talkJob: talk_job, index: view.chosen, look: view.looks[view.chosen]! };
}

const newestMockJob = (db: DatabaseSync, projectId: string): JobRow | undefined =>
  db.prepare(`SELECT * FROM jobs WHERE project_id=? AND ${MOCK_JOBS} AND ${NOT_SET_ASIDE} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(projectId) as JobRow | undefined;

const isOf = (job: JobRow, chosen: Chosen | undefined) => !!chosen && stored(job).looks_job === chosen.looksJob && stored(job).look === chosen.index;

/** The newest mock job of a project, unless it was made from another look than the one chosen now. */
export function currentMockJob(db: DatabaseSync, projectId: string): JobRow | undefined {
  const job = newestMockJob(db, projectId);
  return job && isOf(job, chosenLook(db, projectId)) ? job : undefined;
}

/** The oldest queued mock for this machine that would still be read, of a project that is being set up. */
export function queuedMock(db: DatabaseSync, machineId: string): string | undefined {
  const queued = db.prepare(`SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND ${MOCK_JOBS} AND ${START_SETTING_UP} ORDER BY created_at, rowid`)
    .all(machineId) as unknown as JobRow[];
  return queued.find((job) => isOf(job, chosenLook(db, job.project_id)))?.id;
}

type Outcome = Pick<MockState, 'state' | 'page' | 'screens' | 'added' | 'earlier' | 'failure'>;

const at = (state: MockState['state']): Outcome => ({ state, page: null, screens: [], added: [], failure: null });

function failed(code: WordCode, params: WordParams = {}): Outcome {
  const { tech, plain } = words(code, params);
  return { ...at('failed'), failure: { code, tech, plain } };
}

/** What has become of one mock. A model's answer is checked here, each time it is read. `title` names the page. */
function outcomeOf(job: JobRow, title: string): Outcome {
  if (job.state === 'queued') return at('waiting');
  if (job.state === 'leased') return at('making');
  if (job.state === 'lost') return failed('mock_lost');
  const result = (job.result ? JSON.parse(job.result) : {}) as Partial<RoleJobResult> & { error?: string };
  const detail = (result.error ?? result.detail)?.slice(0, 500);
  if (job.state === 'failed') return failed('mock_failed', { detail });
  if (result.outcome === 'limit') {
    const { until } = limitHold(job.ended_at!, result.limit?.resets_at ?? null, result.limit?.window ?? null);
    return failed('mock_limit', { window: result.limit?.window, until: timeOfDay(until) });
  }
  if (result.outcome === 'env_failed') return failed('mock_machine', { detail });
  if (result.outcome !== 'ok') return failed('mock_failed', { detail });
  const answer = readMock(result.answer);
  if (!answer.ok) return failed(answer.code);
  const { mock } = answer;
  const choices = choicesOf(job);
  const added = mock.added.map((a: MockAdded) => ({ ...a, kept: choices.get(a.part) ?? null }));
  // What this mock lists as added again is decided on its row there.
  const again = new Set(added.map((a) => a.text));
  const earlier = earlierOf(job).filter((e) => !again.has(e.text));
  return {
    ...at('done'), added, ...(earlier.length && { earlier }),
    page: lockedMock({
      title, mock, removed: added.filter((a) => a.kept === false).map((a) => a.part), kept: added.filter((a) => a.kept === true).map((a) => a.part),
    }),
    screens: mock.screens.map(({ id, title: name }) => ({ id, title: name })),
  };
}

const titleOf = (db: DatabaseSync, projectId: string): string => startTalk(db, projectId).summary?.name ?? '';

/** The finished mock of the look chosen now that the project's mock can go back to. */
export function mockBefore(db: DatabaseSync, projectId: string): Before | undefined {
  const before = jobBefore(db, projectId, MOCK_JOBS, (job) => outcomeOf(job, titleOf(db, projectId)).state);
  return before && isOf(before.job, chosenLook(db, projectId)) ? before : undefined;
}

export const goBackToMock = (db: DatabaseSync, projectId: string): WentBack =>
  goBack(db, projectId, MOCK_JOBS, () => mockBefore(db, projectId));

/** Where the mock of a project stands, and what every mock has cost. */
export function projectMock(db: DatabaseSync, projectId: string): MockState {
  const { usd } = db.prepare(`SELECT COALESCE(sum(cost_usd), 0) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${MOCK_JOBS})`)
    .get(projectId) as { usd: number };
  const project = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(projectId) as { setup_state: string } | undefined;
  const settingUp = project?.setup_state === 'setting_up';
  const can_make = settingUp && !!chosenLook(db, projectId);
  const job = currentMockJob(db, projectId);
  if (!job) return { can_make, ...at('none'), cost_usd: usd };
  const wait = job.state === 'queued' ? { wait: queuedWait(db, job, MOCK_WAITS) } : {};
  const outcome = outcomeOf(job, titleOf(db, projectId));
  return { can_make, ...outcome, ...wait, ...backMark(outcome.state, settingUp, () => mockBefore(db, projectId)), cost_usd: usd };
}

/**
 * What the owner has kept and removed so far in this round of the start talk: what the newest mock job was told, as changed
 * since, and the choices made on its own parts. A part listed again and not decided on keeps the earlier choice.
 */
function soFar(db: DatabaseSync, projectId: string, talkJob: string): { kept: string[]; removed: string[] } {
  const job = newestMockJob(db, projectId);
  if (!job || stored(job).talk_job !== talkJob) return { kept: [], removed: [] };
  const before = earlierOf(job);
  const textsOf = (choice: boolean) => new Set(before.filter((e) => e.kept === choice).map((e) => e.text));
  const kept = textsOf(true);
  const removed = textsOf(false);
  for (const { text, kept: choice } of outcomeOf(job, titleOf(db, projectId)).added) {
    if (choice === null) continue;
    (choice ? removed : kept).delete(text);
    (choice ? kept : removed).add(text);
  }
  return { kept: [...kept], removed: [...removed] };
}

/** A job was queued, or none was: one already runs on a machine, or this is missing. */
export type MockJobMade = { ok: true; jobId: string } | { ok: false; why: 'look' | 'running' | 'machine' | 'provider' };

/**
 * Queues one mock in the chosen look, in place of one that still waits. Call inside a transaction. The caller checks that
 * the project is being set up.
 */
export function makeMockJob(ctx: EngineContext, ob: Outbox, projectId: string): MockJobMade {
  const { db } = ctx;
  const chosen = chosenLook(db, projectId);
  if (!chosen) return { ok: false, why: 'look' };
  if (db.prepare(`SELECT 1 FROM jobs WHERE project_id=? AND ${MOCK_JOBS} AND state='leased'`).get(projectId)) return { ok: false, why: 'running' };
  const row = db.prepare('SELECT id, key, name, repo_url, main_branch, machine_id FROM projects WHERE id=?').get(projectId) as
    (MockPayload['project'] & { machine_id: string | null }) | undefined;
  if (!row) throw new Error('mock: there is no such project');
  const { machine_id: own, ...project } = row;
  const machines = machinesFor(db, own);
  if (!machines.length) return { ok: false, why: 'machine' };
  const place = placeFor(ctx, machines);
  if (!place) return { ok: false, why: 'provider' };
  const { machineId, provider } = place;
  const { models } = db.prepare('SELECT models FROM providers WHERE id=?').get(provider.id) as { models: string };
  const { idea, answered, summary } = startTalk(db, projectId);
  const before = soFar(db, projectId, chosen.talkJob);
  const payload: Stored = {
    kind: 'role', role_name: 'mock', person_id: null, provider_id: provider.id, project,
    prompt: mockPrompt({ idea, answered, summary: summary!, look: chosen.look, ...before }), schema: MOCK_SCHEMA,
    role: { provider_kind: provider.kind, model: modelFor(provider.kind, models, 'standard') ?? null, tier: 'standard', effort: 'medium' },
    max_seconds: MOCK_MAX_SECONDS, max_usd: MOCK_MAX_USD,
    talk_job: chosen.talkJob, looks_job: chosen.looksJob, look: chosen.index, ...before, choices: {},
  };
  db.prepare(`DELETE FROM jobs WHERE project_id=? AND ${MOCK_JOBS} AND state='queued'`).run(projectId);
  const jobId = createJob(db, { kind: 'role', projectId, machineId, payload }, ctx.now());
  ob.add('loops');
  return { ok: true, jobId };
}

/** The owner's choice on one part, or null when its mock is gone or a newer one was made. */
export function readPartChoice(db: DatabaseSync, jobId: string, part: string): { kept: boolean | null } | null {
  const job = getJob(db, jobId);
  if (!job || newestMockJob(db, job.project_id)?.id !== jobId) return null;
  return { kept: choicesOf(job).get(part) ?? null };
}

export function writePartChoice(db: DatabaseSync, jobId: string, part: string, kept: boolean | null): void {
  const job = getJob(db, jobId)!;
  const choices = choicesOf(job);
  if (kept === null) choices.delete(part); else choices.set(part, kept);
  db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify({ ...stored(job), choices: Object.fromEntries(choices) }), jobId);
}

/** The owner's choice on one entry of earlier mocks, or null when its mock is gone or a newer one was made. */
export function readEarlierChoice(db: DatabaseSync, jobId: string, n: number): { kept: boolean | null } | null {
  const job = getJob(db, jobId);
  if (!job || newestMockJob(db, job.project_id)?.id !== jobId) return null;
  const entry = earlierOf(job)[n];
  return entry ? { kept: entry.kept } : null;
}

export function writeEarlierChoice(db: DatabaseSync, jobId: string, n: number, kept: boolean | null): void {
  const job = getJob(db, jobId)!;
  const payload: Stored = { ...stored(job), earlier_choices: { ...stored(job).earlier_choices, [n]: kept } };
  db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), jobId);
}
