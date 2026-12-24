// Hands the bisect of a red Maintained main line to a machine: the job that finds the task that broke it, and, when a
// lost connection left it unknown whether the change was taken out, the job that only looks for that. What the runner
// does with either is in runner/bisect.ts; this file only decides when one is made and what it carries.
import type { DatabaseSync } from 'node:sqlite';
import { parseExpect } from '../../shared/runner-api.ts';
import type { BisectPayload, CheckSpec, ProjectInfo } from '../../shared/runner-api.ts';
import { timeOfDay } from '../../shared/time-of-day.ts';
import { words } from '../../shared/words.ts';
import type { Words } from '../../shared/api.ts';
import { bisectMoves } from './bisect-moves.ts';
import type { EngineContext, Outbox } from './context.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { readCheckConfig, withInstall } from './payload.ts';
import { systemEvent, systemEventOnce } from './system-event.ts';
import { hasWorkLoop } from './project-loops.ts';

/** The most bisect jobs one red commit gets, in any state: a job that gave no answer is followed by another, up to here. */
export const MAX_BISECT_JOBS = 3;

/** How long after a search with no answer the next one waits, so a short outage does not use up every job. */
const BISECT_REST_MS = 30 * 60 * 1000;

interface RedBatch { sha: string; from_sha: string | null; failures: string }

export interface PastJob { id: string; state: string; result: string | null; ended_at: number | null }

/** How a done job ended: 'not_run', or the code of its last step. Undefined when it is not done or its result says neither. */
export function endingOf(job: PastJob): unknown {
  if (job.state !== 'done' || job.result === null) return undefined;
  try {
    const r = JSON.parse(job.result) as { outcome?: unknown; outcomes?: unknown } | null;
    if (r?.outcome === 'not_run') return 'not_run';
    return Array.isArray(r?.outcomes) ? (r.outcomes.at(-1) as { code?: unknown } | null | undefined)?.code : undefined;
  } catch { return undefined; }
}

/**
 * Whether a finished job's search never got an answer: it was not run, it ended on tests or an install that could not
 * run ('could_not_run'), or it was broken off by a fault of the computer or the network ('error', for example a fetch that
 * failed; 'revert_unknown', such a fault after a push of the revert, which may have arrived). Only the last step counts;
 * every other ending, 'push_failed' among them, is an answer. A job with no stored result, or one that cannot be read,
 * counts as answered.
 */
function couldNotRun(job: PastJob): boolean {
  const ending = endingOf(job);
  return gotNowhere(ending) || ending === 'revert_unknown';
}

/** Whether an ending is of a search that got no further: not run, tests that could not run, or a fault. */
export const gotNowhere = (ending: unknown): boolean => ending === 'not_run' || ending === 'could_not_run' || ending === 'error';

/**
 * Whether it is still not known if the change was taken out, from the jobs of one red commit, the one that ended last
 * first: the newest done job ended 'revert_unknown', or it got no further and an earlier done one ended 'revert_unknown'.
 */
function stillUnknown(jobs: PastJob[]): boolean {
  const [last, ...earlier] = jobs.filter((j) => j.state === 'done').map(endingOf);
  return last === 'revert_unknown' || (gotNowhere(last) && earlier.includes('revert_unknown'));
}

/**
 * The earlier red runs whose search is left open, the oldest first: not the red commit the project is red on now
 * (`redNow`), it is still not known whether the change is out (stillUnknown), and the task it named still counts as
 * merged, with the change that was in that run, with no revert on record. One whose 3 jobs are used up is no longer open.
 */
function leftOpen(db: DatabaseSync, projectId: string, redNow: string | undefined): { sha: string; task: string; jobs: PastJob[] }[] {
  const runs = db.prepare(`SELECT b.sha, t.id AS task FROM batches b JOIN tasks t ON t.id = b.culprit_task_id AND t.project_id = b.project_id
    WHERE b.project_id=? AND b.ended_at IS NOT NULL AND b.result='red' AND b.revert_sha IS NULL AND t.stage='merged' AND t.merged_at <= b.started_at
    ORDER BY b.ended_at, b.started_at, b.rowid`).all(projectId) as { sha: string; task: string }[];
  // A commit run more than once is one search.
  return [...new Map(runs.map((r) => [r.sha, r])).values()]
    .filter((r) => r.sha !== redNow)
    .map((r) => ({ ...r, jobs: searchesOf(db, projectId, r.sha) }))
    .filter((r) => stillUnknown(r.jobs) && (r.jobs.some(activeJob) || r.jobs.length < MAX_BISECT_JOBS));
}

/** Makes a bisect job for this machine, leases it and returns it. */
function handOut(ctx: EngineContext, machineId: string, payload: BisectPayload, now: number): JobRow {
  const { db } = ctx;
  const id = createJob(db, { kind: 'bisect', projectId: payload.project.id, machineId, payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  return getJob(db, id)!;
}

/** The project's newest finished red run. */
function newestRed(db: DatabaseSync, projectId: string): RedBatch | undefined {
  return db.prepare("SELECT sha, from_sha, failures FROM batches WHERE project_id=? AND ended_at IS NOT NULL AND result='red' ORDER BY ended_at DESC, started_at DESC, rowid DESC LIMIT 1")
    .get(projectId) as RedBatch | undefined;
}

const activeJob = (j: PastJob) => j.state === 'queued' || j.state === 'leased';

const answered = (j: PastJob) => j.state === 'done' && !couldNotRun(j);

/** Every bisect job of one red commit, the one that ended last first; those still going come after all that ended. */
export function searchesOf(db: DatabaseSync, projectId: string, red: string): PastJob[] {
  return db.prepare("SELECT id, state, result, ended_at FROM jobs WHERE kind='bisect' AND project_id=? AND json_extract(payload, '$.red') = ? ORDER BY ended_at DESC, rowid DESC")
    .all(projectId, red) as unknown as PastJob[];
}

/** The job whose search gave no answer and whose rest is still on, the one that ended last. */
const restingJob = (jobs: PastJob[], now: number) =>
  jobs.find((j) => couldNotRun(j) && j.ended_at !== null && now < j.ended_at + BISECT_REST_MS);

/** The commands a search runs: what the red run named as failing, else the project's whole-suite commands. May be none. */
function searchChecks(batch: RedBatch, checkConfig: string): CheckSpec[] {
  let failures: { cmd: string; expect?: string }[] = [];
  try { const parsed = JSON.parse(batch.failures) as unknown; if (Array.isArray(parsed)) failures = parsed as typeof failures; } catch { /* no usable list */ }
  const named = failures.filter((f) => f && typeof f.cmd === 'string' && f.cmd.trim());
  const checks: CheckSpec[] = [...new Map(named.map((f) => [f.cmd, { cmd: f.cmd, expect: f.expect && parseExpect(f.expect) ? f.expect : 'exit0' }])).values()];
  if (checks.length > 0) return checks;
  return [...new Map(readCheckConfig(checkConfig).full.map((f) => [f.cmd, { cmd: f.cmd, expect: 'exit0' }])).values()];
}

/** Whether a run of this red commit has on record the task that broke it. */
const culpritFound = (db: DatabaseSync, projectId: string, red: string): boolean =>
  db.prepare("SELECT 1 FROM batches WHERE project_id=? AND sha=? AND result='red' AND culprit_task_id IS NOT NULL").get(projectId, red) !== undefined;

/** How the search for the newest red commit stands. 'on': one is running or coming. */
export type SearchStanding = 'on' | 'stopped' | 'given_up' | 'given_up_found' | 'no_command' | 'ended';

/**
 * How the search for the newest red commit of a Maintained project stands. It only reads. What starting the loop would
 * not change is named before 'stopped', and a search that is still running is 'on' though the loop is stopped.
 */
export function bisectStanding(db: DatabaseSync, projectId: string): SearchStanding {
  const project = db.prepare(`SELECT p.check_config, ${hasWorkLoop('p.id')} AS looped FROM projects p WHERE p.id=?`).get(projectId) as { check_config: string; looped: number } | undefined;
  const batch = newestRed(db, projectId);
  if (!project || !batch) return 'on';
  const jobs = searchesOf(db, projectId, batch.sha);
  if (jobs.some(answered)) return 'ended';
  if (jobs.some(activeJob)) return 'on';
  if (jobs.length >= MAX_BISECT_JOBS) return culpritFound(db, projectId, batch.sha) ? 'given_up_found' : 'given_up';
  if (searchChecks(batch, project.check_config).length === 0) return 'no_command';
  return project.looped ? 'on' : 'stopped';
}

/** The newest job of one red commit: what the story says follows it is about this one. */
function newestSearch(db: DatabaseSync, projectId: string, red: string): PastJob | undefined {
  return db.prepare("SELECT id, state, result, ended_at FROM jobs WHERE kind='bisect' AND project_id=? AND json_extract(payload, '$.red') = ? ORDER BY rowid DESC LIMIT 1")
    .get(projectId, red) as PastJob | undefined;
}

/**
 * The story's lines about what follows this search, newest first: 'bisect_again' (a time is promised) and
 * 'bisect_waits' (it waits, and the technical text says why).
 */
function linesAfter(db: DatabaseSync, projectId: string, jobId: string): { text_code: string; text_tech: string }[] {
  return db.prepare("SELECT text_code, text_tech FROM events WHERE project_id=? AND task_id IS NULL AND text_code IN ('bisect_again','bisect_waits') AND json_extract(data, '$.after_job') = ? ORDER BY rowid DESC")
    .all(projectId, jobId) as { text_code: string; text_tech: string }[];
}

/** Writes why the search after this job waits. The key is not 'job_id': finishBisect reads that as the end of the job. */
function sayWaits(ctx: EngineContext, ob: Outbox, project: { id: string; key: string }, jobId: string, text: Words & { code: string }): void {
  systemEvent(ctx.db, { at: ctx.now(), projectId: project.id, taskId: null, kind: 'red', text, data: { after_job: jobId } });
  ob.add('events', project.key);
}

/**
 * takeBisect passes over a red project whose loop is stopped or whose stage is not Maintained. Where its story still
 * promises a time for the next search, say that the search waits, and why, and again each time the reason changes.
 */
function takeBackPromises(ctx: EngineContext, ob: Outbox, machine: { id: string }): void {
  const { db } = ctx;
  const projects = db.prepare(`SELECT p.id, p.key, p.stage FROM projects p
    WHERE p.machine_id=? AND p.red_since IS NOT NULL AND (p.stage<>'maintained' OR NOT ${hasWorkLoop('p.id')}) ORDER BY p.key`).all(machine.id) as { id: string; key: string; stage: string }[];
  for (const p of projects) {
    const batch = newestRed(db, p.id);
    if (!batch) continue;
    const newest = newestSearch(db, p.id, batch.sha);
    if (!newest) continue;
    const [last] = linesAfter(db, p.id, newest.id);
    // The stage is named first: starting the loop would not be enough while the project is not Maintained.
    const text = words('bisect_waits', { why: p.stage === 'maintained' ? 'stopped' : 'stage' });
    if (last && (last.text_code === 'bisect_again' || last.text_tech !== text.tech)) sayWaits(ctx, ob, p, newest.id, text);
  }
}

/**
 * When the promised time passes while the full test run is still going, say what is waited for, unless the newest line
 * about what follows this search says it already: once after the promise, and again after each line that said otherwise.
 */
function sayTesting(ctx: EngineContext, ob: Outbox, project: { id: string; key: string }): void {
  const { db } = ctx;
  const batch = newestRed(db, project.id);
  if (!batch) return;
  const newest = newestSearch(db, project.id, batch.sha);
  if (!newest || newest.ended_at === null || ctx.now() < newest.ended_at + BISECT_REST_MS) return;
  const lines = linesAfter(db, project.id, newest.id);
  const text = words('bisect_waits', { why: 'testing' });
  if (!lines.some((l) => l.text_code === 'bisect_again') || lines[0]!.text_tech === text.tech) return;
  if (bisectStanding(db, project.id) === 'on') sayWaits(ctx, ob, project, newest.id, text);
}

/**
 * For each Maintained project on this machine whose loop is running, with no whole-suite run going. First, an earlier red
 * run whose search is left open (leftOpen) gets a job that only looks for the revert, within the limits below; while one is
 * open, a newer red commit's search waits, since a revert that did arrive is a move of the main line not yet on record.
 * No line about a red main line is written for such a job. Otherwise, when the main line is red,
 * makes the bisect job of its latest red run for this machine, leases it and returns it. One red commit has at most
 * one job queued or leased, and at most 3 jobs in all. A done job that answered ends the search. A lost or failed job is
 * followed by the next one at once, a done job with no answer (not run, or a last step 'could_not_run', 'error' or
 * 'revert_unknown') only 30 minutes after it ended, and the project's story says once when that is. A job that follows an
 * earlier one of the same red commit is said too, and a promised time is taken back while the loop is stopped or the
 * stage is not Maintained. A promised time that passes during a whole-suite run is said too, and again when the story
 * has since said something else.
 */
export function takeBisect(ctx: EngineContext, ob: Outbox, machine: { id: string }): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  takeBackPromises(ctx, ob, machine);
  const projects = db.prepare(`SELECT p.id, p.key, p.name, p.repo_url, p.main_branch, p.check_config, p.red_since FROM projects p
    WHERE p.machine_id=? AND ${hasWorkLoop('p.id')} AND p.stage='maintained' ORDER BY p.key`).all(machine.id) as unknown as (ProjectInfo & { check_config: string; red_since: number | null })[];
  for (const p of projects) {
    if (db.prepare('SELECT 1 FROM batches WHERE project_id=? AND ended_at IS NULL').get(p.id)) {
      if (p.red_since !== null) sayTesting(ctx, ob, p);
      continue;
    }
    const batch = p.red_since === null ? undefined : newestRed(db, p.id);
    const project = { id: p.id, key: p.key, name: p.name, repo_url: p.repo_url, main_branch: p.main_branch };
    const open = leftOpen(db, p.id, batch?.sha);
    if (open.length > 0) {
      const next = open.find((o) => !o.jobs.some(activeJob) && !restingJob(o.jobs, now));
      if (!next) continue;
      // No tests, no install: a runner too old to know `only_look` changes nothing with this.
      return handOut(ctx, machine.id, { kind: 'bisect', project, green: null, red: next.sha, merged: [], checks: [], timeout_s: readCheckConfig(p.check_config).timeout_s, only_look: next.task }, now);
    }
    if (!batch) continue;
    const jobs = searchesOf(db, p.id, batch.sha);
    if (jobs.some((j) => activeJob(j) || answered(j))) continue;
    if (jobs.length >= MAX_BISECT_JOBS) {
      // No job of this red commit gave an answer and no more are made: say so once (takeBisect runs on every claim).
      if (systemEventOnce(db, { at: now, projectId: p.id, kind: 'red', text: words('bisect_given_up', { found: culpritFound(db, p.id, batch.sha) }), data: {}, oncePerRed: batch.sha })) ob.add('events', p.key);
      continue;
    }
    const resting = restingJob(jobs, now);
    if (resting) {
      // Say that another search is coming, once for each search without an answer, and again when the story has since said
      // that it waits. The key is not 'job_id': finishBisect reads an event with that key as the end of the job.
      if (linesAfter(db, p.id, resting.id)[0]?.text_code !== 'bisect_again') {
        systemEvent(db, { at: now, projectId: p.id, taskId: null, kind: 'red', text: words('bisect_again', { next: timeOfDay(resting.ended_at! + BISECT_REST_MS) }), data: { after_job: resting.id } });
        ob.add('events', p.key);
      }
      continue;
    }
    const moves = batch.from_sha === null ? null : bisectMoves(db, p.id, batch.from_sha, batch.sha);
    const config = readCheckConfig(p.check_config);
    const checks = searchChecks(batch, p.check_config);
    if (checks.length === 0) {
      // Nobody can look for the culprit: say so once for this red commit (takeBisect runs on every claim).
      if (systemEventOnce(db, { at: now, projectId: p.id, kind: 'red', text: words('bisect_no_command'), data: {}, oncePerRed: batch.sha })) ob.add('events', p.key);
      continue;
    }
    const job = handOut(ctx, machine.id, {
      kind: 'bisect', project,
      green: batch.from_sha, red: batch.sha, merged: (moves ?? []).map((m) => ({ task_id: m.taskId, from: m.from, sha: m.sha })),
      checks, timeout_s: config.timeout_s, ...withInstall(p.check_config),
    }, now);
    if (jobs.length > 0) {
      // 'for_job', not 'job_id': see above.
      systemEvent(db, { at: now, projectId: p.id, taskId: null, kind: 'red', text: words('bisect_looking', { n: jobs.length + 1 }), data: { for_job: job.id } });
      ob.add('events', p.key);
    }
    return job;
  }
  return null;
}
