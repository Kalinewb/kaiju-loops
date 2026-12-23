// "Check the promises" in the engine (the machine's half is roles/promises.ts). Writing the list is one role job with no task
// and no person, made as a mock is (mock-job.ts). Nothing else is stored: what the owner sees is read from the project's
// newest promises job. Its lines come from the stored answer until the owner changes one; from then on they are kept in that
// job's payload, so writing again never has to touch what an earlier job holds. A job names the mock and the choices it was
// written from: when they differ, the lines stay and are marked outdated, and a job that still waits is not handed out.
// A job set aside by going back to an earlier list (looks-job.ts) is not read as the newest.
import type { DatabaseSync } from 'node:sqlite';
import type { PromiseLine, PromiseState } from '../../shared/promise-list.ts';
import type { PromisesPayload, RoleJobResult } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { WordCode, WordParams } from '../../shared/words.ts';
import type { EngineContext, Outbox } from './context.ts';
import { limitHold } from './hold.ts';
import { createJob, getJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { NOT_SET_ASIDE, backMark, goBack, jobBefore } from './looks-job.ts';
import type { Before, WentBack } from './looks-job.ts';
import { currentMockJob, earlierChanged, projectMock } from './mock-job.ts';
import { PROMISES_SCHEMA, promisesPrompt, readPromises } from './roles/promises.ts';
import { START_SETTING_UP, machinesFor, placeFor, queuedWait, startTalk } from './start-job.ts';
import type { WaitCodes } from './start-job.ts';

/** The most one writing of the list may take and cost. */
export const PROMISES_MAX_SECONDS = 300;
export const PROMISES_MAX_USD = 1;

/** The most lines of each kind the owner's list holds. More than a model may write, so there is room to add. */
export const MAX_LINES: Record<PromiseLine['kind'], number> = { promise: 20, not_included: 12 };
export const MAX_LINE_TEXT = 160;

/** The jobs that write the list. */
export const PROMISES_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='promises'";

const PROMISES_WAITS: WaitCodes = { machine: 'promises_wait_machine', slots: 'promises_wait_slots', pickup: 'promises_wait_pickup' };

/** A line with its place in the list. The place never changes, so taking one line out does not move another. */
export type StoredLine = PromiseLine & { place: number };

/**
 * `mock_job` and `choices` are what the list is written from: the choices on that mock's parts, and each later change of what
 * earlier mocks left in the app. `carried` are the owner's own lines of the lists before.
 * `lines` and `next_place` are there from the owner's first change of this list, and `set_aside` once the owner went back
 * past this job.
 */
type Stored = PromisesPayload & {
  mock_job: string; choices: Record<string, boolean>; carried: PromiseLine[];
  lines?: StoredLine[]; next_place?: number; set_aside?: true;
};

const stored = (job: JobRow): Stored => JSON.parse(job.payload) as Stored;

/** A text in the form in which it is compared: how many spaces stand between words, and capitals, make no difference. */
export const comparedText = (text: string) => text.replace(/\s+/g, ' ').toLowerCase();

/** Two lines say the same when only spaces or capitals differ, as when a list is checked (shared/promises.ts). */
export const sameText = (a: string, b: string) => comparedText(a) === comparedText(b);

const newestJob = (db: DatabaseSync, projectId: string): JobRow | undefined =>
  db.prepare(`SELECT * FROM jobs WHERE project_id=? AND ${PROMISES_JOBS} AND ${NOT_SET_ASIDE} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(projectId) as JobRow | undefined;

/** The mock of a project as far as the list is concerned: whether it is done, what is undecided and what was chosen. */
function mockNow(db: DatabaseSync, projectId: string) {
  const mock = projectMock(db, projectId);
  const job = mock.state === 'done' ? currentMockJob(db, projectId)! : null;
  const onParts = mock.added.flatMap((a) => (a.kept === null ? [] : [[a.part, a.kept] as const]));
  return {
    jobId: job?.id ?? null,
    undecided: mock.added.filter((a) => a.kept === null).length,
    choices: { ...Object.fromEntries(onParts), ...(job && earlierChanged(job, mock.earlier ?? [])) },
    kept: [...mock.screens.map((s) => s.title), ...[...mock.added, ...(mock.earlier ?? [])].filter((a) => a.kept === true).map((a) => a.text)],
  };
}

const choiceKey = (choices: Record<string, boolean>) => JSON.stringify(Object.entries(choices).sort(([a], [b]) => (a < b ? -1 : 1)));

function isOutdated(job: JobRow, mock: ReturnType<typeof mockNow>): boolean {
  const from = stored(job);
  return mock.jobId !== from.mock_job || choiceKey(mock.choices) !== choiceKey(from.choices);
}

/** The oldest queued job for this machine that would still be of use, of a project that is being set up. */
export function queuedPromises(db: DatabaseSync, machineId: string): string | undefined {
  const queued = db.prepare(`SELECT * FROM jobs WHERE state='queued' AND machine_id=? AND ${PROMISES_JOBS} AND ${START_SETTING_UP} ORDER BY created_at, rowid`)
    .all(machineId) as unknown as JobRow[];
  return queued.find((job) => !isOutdated(job, mockNow(db, job.project_id)))?.id;
}

/**
 * The model's lines, then the owner's own of the lists before. An owner's line whose text the model wrote too takes that
 * line's place, so it is there once and stays the owner's. The owner's lines are never dropped: the model's give way when
 * a kind would hold more than it may.
 */
function merged(jobId: string, written: { promises: string[]; not_included: string[] }, carried: PromiseLine[]): StoredLine[] {
  const own = [...carried];
  const prefix = jobId.slice(0, 8);
  const lines = ([['promise', 'p', written.promises], ['not_included', 'n', written.not_included]] as const).flatMap(([kind, letter, texts]) =>
    texts.map((text, i): PromiseLine => {
      const at = own.findIndex((o) => sameText(o.text, text));
      return at >= 0 ? own.splice(at, 1)[0]! : { id: `${prefix}-${letter}${i + 1}`, kind, text, by: 'ai' };
    }));
  lines.push(...own);
  for (const kind of ['promise', 'not_included'] as const) {
    let over = lines.filter((l) => l.kind === kind).length - MAX_LINES[kind];
    for (let i = lines.length - 1; i >= 0 && over > 0; i--) {
      if (lines[i]!.kind === kind && lines[i]!.by === 'ai') { lines.splice(i, 1); over--; }
    }
  }
  return lines.map((line, place) => ({ ...line, place }));
}

type Outcome = Pick<PromiseState, 'state' | 'failure'> & { lines: StoredLine[] };

const at = (state: PromiseState['state']): Outcome => ({ state, lines: [], failure: null });

function failed(code: WordCode, params: WordParams = {}): Outcome {
  const { tech, plain } = words(code, params);
  return { ...at('failed'), failure: { code, tech, plain } };
}

/** What has become of one job. A model's answer is checked here, each time it is read. */
function outcomeOf(job: JobRow): Outcome {
  if (job.state === 'queued') return at('waiting');
  if (job.state === 'leased') return at('writing');
  if (job.state === 'lost') return failed('promises_lost');
  const result = (job.result ? JSON.parse(job.result) : {}) as Partial<RoleJobResult> & { error?: string };
  const detail = (result.error ?? result.detail)?.slice(0, 500);
  if (job.state === 'failed') return failed('promises_failed', { detail });
  if (result.outcome === 'limit') {
    const { until } = limitHold(job.ended_at!, result.limit?.resets_at ?? null, result.limit?.window ?? null);
    return failed('promises_limit', { window: result.limit?.window, until: timeOfDay(until) });
  }
  if (result.outcome === 'env_failed') return failed('promises_machine', { detail });
  if (result.outcome !== 'ok') return failed('promises_failed', { detail });
  const answer = readPromises(result.answer);
  if (!answer.ok) return { ...at('failed'), failure: { code: answer.code, tech: answer.tech, plain: answer.why } };
  const { lines, carried } = stored(job);
  return { ...at('done'), lines: lines ?? merged(job.id, answer.promises, carried) };
}

/** The owner's own lines of a list and of those before it, for the next one. */
function ownLines(job: JobRow | undefined): PromiseLine[] {
  if (!job) return [];
  const { state, lines } = outcomeOf(job);
  if (state !== 'done') return stored(job).carried;
  return lines.filter((l) => l.by === 'owner').map(({ place: _place, ...line }) => line);
}

/** The finished list that the project's promises can go back to. */
export const promisesBefore = (db: DatabaseSync, projectId: string): Before | undefined =>
  jobBefore(db, projectId, PROMISES_JOBS, (job) => outcomeOf(job).state);

export const goBackToPromises = (db: DatabaseSync, projectId: string): WentBack =>
  goBack(db, projectId, PROMISES_JOBS, () => promisesBefore(db, projectId));

/** Where the list of a project stands, and what every writing of it has cost. */
export function projectPromises(db: DatabaseSync, projectId: string): PromiseState {
  const { usd } = db.prepare(`SELECT COALESCE(sum(cost_usd), 0) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE project_id=? AND ${PROMISES_JOBS})`)
    .get(projectId) as { usd: number };
  const project = db.prepare('SELECT setup_state FROM projects WHERE id=?').get(projectId) as { setup_state: string } | undefined;
  const mock = mockNow(db, projectId);
  const settingUp = project?.setup_state === 'setting_up';
  const can_make = settingUp && mock.jobId !== null && mock.undecided === 0;
  const head = { can_make, undecided: mock.undecided };
  const job = newestJob(db, projectId);
  if (!job) return { ...head, ...at('none'), outdated: false, cost_usd: usd };
  const { state, lines, failure } = outcomeOf(job);
  const outdated = isOutdated(job, mock);
  let wait: PromiseState['wait'];
  if (job.state === 'queued') {
    // A job written from an older mock or choice is never handed out, so that is what it waits for: being asked again.
    if (outdated) {
      const { tech, plain } = words('promises_wait_changed');
      wait = { code: 'promises_wait_changed', tech, plain };
    } else wait = queuedWait(db, job, PROMISES_WAITS);
  }
  const back = backMark(state, settingUp, () => promisesBefore(db, projectId));
  return { ...head, state, lines: lines.map(({ place: _place, ...line }) => line), outdated, ...(wait && { wait }), ...back, failure, cost_usd: usd };
}

/** A job was queued, or none was: this is missing or undecided, or one already runs on a machine. */
export type PromisesJobMade = { ok: true; jobId: string } | { ok: false; why: 'mock' | 'undecided' | 'running' | 'machine' | 'provider' };

/**
 * Queues one writing of the list, in place of one that still waits. Call inside a transaction. The caller checks that the
 * project is being set up.
 */
export function makePromisesJob(ctx: EngineContext, ob: Outbox, projectId: string): PromisesJobMade {
  const { db } = ctx;
  const mock = mockNow(db, projectId);
  if (mock.jobId === null) return { ok: false, why: 'mock' };
  if (mock.undecided) return { ok: false, why: 'undecided' };
  if (db.prepare(`SELECT 1 FROM jobs WHERE project_id=? AND ${PROMISES_JOBS} AND state='leased'`).get(projectId)) return { ok: false, why: 'running' };
  const row = db.prepare('SELECT id, key, name, repo_url, main_branch, machine_id FROM projects WHERE id=?').get(projectId) as
    (PromisesPayload['project'] & { machine_id: string | null }) | undefined;
  if (!row) throw new Error('promises: there is no such project');
  const { machine_id: own, ...project } = row;
  const machines = machinesFor(db, own);
  if (!machines.length) return { ok: false, why: 'machine' };
  const place = placeFor(ctx, machines);
  if (!place) return { ok: false, why: 'provider' };
  const { machineId, provider } = place;
  const { idea, answered, summary } = startTalk(db, projectId);
  const payload: Stored = {
    kind: 'role', role_name: 'promises', person_id: null, provider_id: provider.id, project,
    prompt: promisesPrompt({ idea, answered, summary: summary!, kept: mock.kept }), schema: PROMISES_SCHEMA,
    role: { provider_kind: provider.kind, model: provider.model, tier: 'small', effort: 'low' },
    max_seconds: PROMISES_MAX_SECONDS, max_usd: PROMISES_MAX_USD,
    mock_job: mock.jobId, choices: mock.choices, carried: ownLines(newestJob(db, projectId)),
  };
  db.prepare(`DELETE FROM jobs WHERE project_id=? AND ${PROMISES_JOBS} AND state='queued'`).run(projectId);
  const jobId = createJob(db, { kind: 'role', projectId, machineId, payload }, ctx.now());
  ob.add('loops');
  return { ok: true, jobId };
}

/** The finished list of a project that lines can be changed in, or null. */
export function finishedList(db: DatabaseSync, projectId: string): { jobId: string; lines: StoredLine[] } | null {
  const job = newestJob(db, projectId);
  if (!job) return null;
  const { state, lines } = outcomeOf(job);
  return state === 'done' ? { jobId: job.id, lines } : null;
}

/** The lines of one list, or null when it is gone or a newer one was asked for. */
export function linesOf(db: DatabaseSync, jobId: string): StoredLine[] | null {
  const job = getJob(db, jobId);
  if (!job) return null;
  const list = finishedList(db, job.project_id!);
  return list?.jobId === jobId ? list.lines : null;
}

/** Puts one line into a finished list, in place of the one with its id, or takes it out (null). Call in a transaction. */
export function writeLine(db: DatabaseSync, jobId: string, lineId: string, line: Omit<StoredLine, 'id'> | null): void {
  const job = getJob(db, jobId)!;
  const before = linesOf(db, jobId)!;
  const lines = before.filter((l) => l.id !== lineId);
  if (line) lines.push({ id: lineId, ...line });
  lines.sort((a, b) => a.place - b.place);
  const used = stored(job).next_place ?? before.reduce((n, l) => Math.max(n, l.place + 1), 0);
  const next_place = Math.max(used, line ? line.place + 1 : 0);
  db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify({ ...stored(job), lines, next_place }), jobId);
}

/** The place for a line added to a finished list: after every line it has had since the owner's first change. */
export function nextPlace(db: DatabaseSync, jobId: string): number {
  return stored(getJob(db, jobId)!).next_place ?? linesOf(db, jobId)!.reduce((n, l) => Math.max(n, l.place + 1), 0);
}
