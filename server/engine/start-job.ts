// The start talk in the engine (docs/PRODUCT.md "Starting a project"; the rules are in roles/start.ts). A round of questions
// is one role job with no task and no person: it names its AI provider itself, so it can be asked before a project has a
// loop or a team. Nothing else is stored: what the talk shows is read from the project's start jobs, and making one starts
// nothing else (no task, no goal, no change to the loop). claim.ts hands the job out. A queued round says why it waits, and
// one whose machine has gone away may move to another.
// Reading the project (read-job.ts) is the other such job, and takes from here the sample machines, the choice of machine
// and provider, and why a queued job waits.
import type { DatabaseSync } from 'node:sqlite';
import type { StartPayload } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { WordCode } from '../../shared/words.ts';
import type { EngineContext, Outbox } from './context.ts';
import { providerHold, providerHolds } from './hold.ts';
import { createJob, leasedCount } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { providerKey } from './keys.ts';
import { listedModel } from './payload.ts';
import { MAX_ANSWER, MAX_IDEA, MAX_ROUNDS, START_SCHEMA, asksAssumptions, readStartAnswer, startPrompt } from './roles/start.ts';
import type { StartRefusedLine, StartSummary } from './roles/start.ts';
import { sampleMachines } from './sample-projects.ts';
import { setupSpend } from './setup-cost.ts';
import { setupOutcome } from './setup-outcome.ts';
import type { SetupCodes } from './setup-outcome.ts';
import { START_MAX_SECONDS } from '../../shared/start-talk.ts';

/** The most one round of questions may take (from shared/start-talk.ts) and cost. */
export { START_MAX_SECONDS };
export const START_MAX_USD = 0.5;

/** The jobs of the start talk. */
export const START_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='start'";
/** A queued round is handed out, or moved, only while its project is still being set up. */
export const START_SETTING_UP = "project_id IN (SELECT id FROM projects WHERE setup_state='setting_up')";

export type StartTalkInput = StartPayload['talk'];
/** Why the answer before was not used, when the prompt says so. */
type Line = 'start_repeated' | StartRefusedLine;
/** The round is kept with the job, because in the last one only a summary is taken; the line, so that a failed try keeps it. */
type Stored = StartPayload & { round: number; line?: Line };

export interface StartTalk {
  state: 'none' | 'waiting' | 'thinking' | 'questions' | 'summary' | 'failed';
  idea: string;
  answered: StartTalkInput['answered'];
  /** The questions that wait for an answer; empty in every other state. */
  questions: string[];
  summary: StartSummary | null;
  failure: { code: WordCode; tech: string; plain: string } | null;
  /** Why the round has not been picked up yet; present only while the state is 'waiting'. */
  wait?: { code: WordCode; tech: string; plain: string };
  /** What every round for this project has cost together. */
  cost_usd: number;
  /** Present only when some of that work reported no price, so `cost_usd` leaves it out. */
  cost_partial?: true;
}

/** A job was queued, or none was because this is missing. */
export type StartJobMade = { ok: true; jobId: string } | { ok: false; missing: 'machine' | 'provider' };

/** Which machines do no real work, so never get a talk. */
export { sampleMachines };

/**
 * The ready or running machines: the project's own first, then in the order they joined. A sample machine is never in the
 * list, not even the project's own.
 */
export function machinesFor(db: DatabaseSync, own: string | null): string[] {
  const sample = sampleMachines(db);
  const rows = db.prepare("SELECT id FROM machines WHERE state IN ('ready','running') ORDER BY (id IS ?) DESC, rowid")
    .all(own) as { id: string }[];
  return rows.map((m) => m.id).filter((id) => !sample(id));
}

export interface Usable { id: string; kind: string; model: string | null }

/**
 * A provider that can really answer on this machine: a command-line one the machine reported as working, or an address with
 * a saved key and a listed model (no machine checks those). One that is not waiting for its usage limit goes first, then the
 * oldest. The cheapest listed strength is used.
 */
export function providerFor(ctx: EngineContext, machineId: string): Usable | undefined {
  const rows = ctx.db.prepare(`SELECT v.id, v.kind, v.base_url, v.models, m.ok FROM providers v
    LEFT JOIN machine_providers m ON m.provider_id = v.id AND m.machine_id = ?
    WHERE v.id NOT LIKE 'sample-%' ORDER BY v.created_at, v.id`).all(machineId) as { id: string; kind: string; base_url: string | null; models: string; ok: number | null }[];
  const usable = rows.flatMap((r): Usable[] => {
    const small = listedModel(r.models, 'small');
    // A command-line provider knows its own models, so none has to be named.
    if (r.kind !== 'openai-compat') return r.ok === 1 ? [{ id: r.id, kind: r.kind, model: small ?? null }] : [];
    const model = small ?? listedModel(r.models, 'standard') ?? listedModel(r.models, 'strong');
    return model && r.base_url?.trim() && providerKey(ctx.dataDir, r.id) ? [{ id: r.id, kind: r.kind, model }] : [];
  });
  const holds = providerHolds(ctx.db, machineId, ctx.now());
  return usable.find((p) => !providerHold(holds, p)) ?? usable[0];
}

/** The first of these machines that has a provider which can answer, with that provider. */
export function placeFor(ctx: EngineContext, machineIds: string[]): { machineId: string; provider: Usable } | undefined {
  for (const machineId of machineIds) {
    const provider = providerFor(ctx, machineId);
    if (provider) return { machineId, provider };
  }
  return undefined;
}

const newestJob = (db: DatabaseSync, projectId: string): JobRow | undefined =>
  db.prepare(`SELECT * FROM jobs WHERE project_id=? AND ${START_JOBS} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(projectId) as JobRow | undefined;

type Outcome = Pick<StartTalk, 'state' | 'questions' | 'summary' | 'failure'>;

const CODES: SetupCodes = { lost: 'start_talk_lost', job: 'start_talk_failed', limit: 'start_talk_limit', machine: 'start_talk_machine', other: 'start_talk_failed' };

/** What has become of one round. A model's answer is checked here, each time it is read. */
function outcomeOf(job: JobRow): Outcome {
  const at = (state: StartTalk['state']): Outcome => ({ state, questions: [], summary: null, failure: null });
  const now = setupOutcome(job, CODES);
  if (now.at === 'queued') return at('waiting');
  if (now.at === 'leased') return at('thinking');
  if (now.at === 'failed') return { ...at('failed'), failure: now.failure };
  const { round, talk, schema } = JSON.parse(job.payload) as Stored;
  const answer = readStartAnswer(now.answer, { last: round >= MAX_ROUNDS, answered: talk.answered, older: !asksAssumptions(schema) });
  if (!answer.ok) return { ...at('failed'), failure: { ...words(answer.code), code: answer.code } };
  return 'questions' in answer ? { ...at('questions'), questions: answer.questions } : { ...at('summary'), summary: answer.summary };
}

/** The failures of a round that got no answer at all: an error, the machine, a usage limit, a failed or a lost job. */
const NO_ANSWER: ReadonlySet<WordCode> = new Set<WordCode>(['start_talk_failed', 'start_talk_machine', 'start_talk_limit', 'start_talk_lost']);
const isRefusal = (code: WordCode | undefined): code is StartRefusedLine =>
  code === 'start_summary' || code === 'start_questions' || code === 'start_unreadable';

/**
 * Which round a new job is, and which line its prompt gets. It is the first while nothing is answered; after that one more
 * than the last job's when it asked questions, and the same when it did not (the same round is being tried again). The line
 * says why the answer before was not used, so that the same paid mistake is not asked for again:
 * - the last job's questions had all been answered before: the model has nothing left to ask, so the new job is the last
 *   round, which takes only a summary;
 * - the last round's answer could not be used: the last round again, told what was wrong with that answer only;
 * - the last job got no answer at all: the same round, with the line that job had.
 * In every other case there is no line: a refused answer of an earlier round is asked again as it was.
 * When an earlier answer was `changed`, the round is always the last job's: a change never uses up a round or gives one back.
 */
function roundOf(previous: JobRow | undefined, answered: number, changed: boolean): { round: number; line?: Line } {
  if (!answered || !previous) return { round: 1 };
  const { state, failure } = outcomeOf(previous);
  const code = failure?.code;
  if (code === 'start_repeated' && !changed) return { round: MAX_ROUNDS, line: code };
  const { round, line } = JSON.parse(previous.payload) as Stored;
  if (round >= MAX_ROUNDS && isRefusal(code)) return { round: MAX_ROUNDS, line: code };
  if (code && NO_ANSWER.has(code)) return { round, line };
  return { round: round + (state === 'questions' && !changed ? 1 : 0) };
}

/**
 * Queues one round of the start talk for a project. Call inside a transaction. The caller checks what the owner typed and
 * tells them what is wrong with it; an empty or too long text here is a mistake in the code and throws. `changed` says that
 * an earlier answer was replaced, and no open question was answered.
 */
export function makeStartJob(ctx: EngineContext, ob: Outbox, projectId: string, { idea, answered }: StartTalkInput, changed = false): StartJobMade {
  if (!idea.trim() || idea.length > MAX_IDEA || answered.some((a) => a.answer.length > MAX_ANSWER)) {
    throw new Error('start talk: the idea is empty, or the idea or an answer is too long');
  }
  const { db } = ctx;
  const row = db.prepare('SELECT id, key, name, repo_url, main_branch, machine_id FROM projects WHERE id=?').get(projectId) as
    (StartPayload['project'] & { machine_id: string | null }) | undefined;
  if (!row) throw new Error('start talk: there is no such project');
  const { machine_id: own, ...project } = row;
  const machines = machinesFor(db, own);
  if (!machines.length) return { ok: false, missing: 'machine' };
  const place = placeFor(ctx, machines);
  if (!place) return { ok: false, missing: 'provider' };
  const { machineId, provider } = place;
  const { round, line } = roundOf(newestJob(db, projectId), answered.length, changed);
  const why = line === 'start_repeated' ? { repeated: true } : { refused: line };
  const payload: Stored = {
    kind: 'role', role_name: 'start', person_id: null, provider_id: provider.id, project,
    prompt: startPrompt({ idea, answered, round, ...why }), schema: START_SCHEMA,
    role: { provider_kind: provider.kind, model: provider.model, tier: 'small', effort: 'low' },
    max_seconds: START_MAX_SECONDS, max_usd: START_MAX_USD, talk: { idea, answered }, round, ...(line && { line }),
  };
  const jobId = createJob(db, { kind: 'role', projectId, machineId, payload }, ctx.now());
  ob.add('loops');
  return { ok: true, jobId };
}

/**
 * The oldest queued round whose machine is neither ready nor running moves to the machine that is asking, when that one is
 * real and has a provider which can answer. It takes that provider and its model; the prompt, the talk and the round stay.
 * A round of a project whose setup is finished does not move. Gives the job's id. Call inside a transaction.
 */
export function moveStartJob(ctx: EngineContext, machineId: string): string | undefined {
  if (sampleMachines(ctx.db)(machineId)) return undefined;
  const job = ctx.db.prepare(`SELECT id, payload FROM jobs WHERE state='queued' AND ${START_JOBS} AND ${START_SETTING_UP}
    AND machine_id IN (SELECT id FROM machines WHERE state NOT IN ('ready','running')) ORDER BY created_at, rowid LIMIT 1`).get() as Pick<JobRow, 'id' | 'payload'> | undefined;
  const provider = job && providerFor(ctx, machineId);
  if (!job || !provider) return undefined;
  const payload = JSON.parse(job.payload) as Stored;
  payload.provider_id = provider.id;
  payload.role = { ...payload.role, provider_kind: provider.kind, model: provider.model };
  ctx.db.prepare('UPDATE jobs SET machine_id=?, payload=? WHERE id=?').run(machineId, JSON.stringify(payload), job.id);
  return job.id;
}

/** The three reasons a queued job waits, each in the words of its kind of job. */
export interface WaitCodes { machine: WordCode; slots: WordCode; pickup: WordCode }

/** Why a queued job has not been picked up, the first that fits: its machine is away, its places for work are taken, or it has not asked yet. */
export function queuedWait(db: DatabaseSync, job: JobRow, codes: WaitCodes): { code: WordCode; tech: string; plain: string } {
  const machine = db.prepare('SELECT id, name, state, engineer_slots, last_seen_at FROM machines WHERE id=?').get(job.machine_id) as
    { id: string; name: string; state: string; engineer_slots: number; last_seen_at: number | null };
  const code = machine.state === 'asleep' || machine.state === 'offline' ? codes.machine
    : leasedCount(db, machine.id, ['build', 'review', 'role']) >= machine.engineer_slots ? codes.slots
      : codes.pickup;
  const since = machine.last_seen_at === null ? undefined : timeOfDay(machine.last_seen_at);
  const { tech, plain } = words(code, { machineName: machine.name, since });
  return { code, tech, plain };
}

const START_WAITS: WaitCodes = { machine: 'start_wait_machine', slots: 'start_wait_slots', pickup: 'start_wait_pickup' };

/** Where the start talk of a project stands: its newest round, and what all rounds have cost. */
export function startTalk(db: DatabaseSync, projectId: string): StartTalk {
  const job = newestJob(db, projectId);
  if (!job) return { state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 };
  const { talk } = JSON.parse(job.payload) as Stored;
  const spent = setupSpend(db, projectId, START_JOBS);
  const wait = job.state === 'queued' ? { wait: queuedWait(db, job, START_WAITS) } : {};
  return { ...outcomeOf(job), ...wait, idea: talk.idea, answered: talk.answered, ...spent };
}

/**
 * What the owner is told when the setup is finished while a round still waits for a computer, since it is never handed
 * out once the project is ready; undefined when no round waits. Only reads.
 */
export function startNote(db: DatabaseSync, projectId: string) {
  const talk = startTalk(db, projectId);
  if (talk.state !== 'waiting') return undefined;
  // A round with answers follows questions, so the idea was asked. An earlier idea may have cost money too, also with a
  // provider that reports no price.
  return talk.answered.length ? words('start_talk_answers_not_sent')
    : words('start_talk_not_asked', { spent: talk.cost_usd > 0 || !!talk.cost_partial });
}
