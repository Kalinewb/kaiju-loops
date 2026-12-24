// The people who look around do so when their loop wakes (docs/PRODUCT.md, "Projects and loops"): auditors, testers and the
// feature designer are given a look job, and the answer becomes tasks or ideas (roles/findings.ts).
// Like the lead's job (lead-job.ts) it has no task. The static import of roles/findings.ts also makes Undo of what they added
// known from the moment the server starts.
//
// They are the people of a checking loop (job 'check'), and nobody there has a schedule of their own: the loop's `wakes` and
// `wakes_arg` say when each of them looks, judged from that person's own last look. A daily checking loop looks once a day
// whether or not anything was merged, and a rule that counts merges stays that rule also when nobody may change code.
// A rule that waits for little left to build looks at most once a day with a person whose finds become ideas, since no
// idea is something ready to build. With a person whose finds become tasks, a task that still waits to be sorted counts for
// such a rule as supply beside the ready ones, also one the product manager has given up on: it stands on the board with its
// own cause, and more finds would end the same way. And when none of the tasks of their last look is left, sorted in or still
// unsorted (each was put off, dropped or taken back), that look counts as one that made nothing.
//
// A team's own checking loops (`of_team`, see team.ts) look as the team always did. While the Build loop runs, a daily one
// waits for something merged since the last look. When nobody may change code nothing is merged, so a rule that runs on
// changes or merges runs daily.
//
// A rule that looks only when asked waits for the owner (`loops.asked_at`). The ask covers the people who worked in the loop
// when it was made (`loops.asked_people`): each of them looks until one look of theirs that started since the ask brought an
// answer, whether or not anything was merged. Somebody who joined or was switched on after it waits for the next ask.
//
// Apart from the ask nothing here is stored beyond the jobs that already exist, so what to do next is read from them. The
// wait of a rule is counted from the person's newest look job, whatever became of it. What they "last looked" at is their
// newest job that brought an answer: a limit, a failure of the machine, a failed job and a lost lease looked at nothing, so
// what was merged before them is still to be looked at. A person who looks on changes or after some merges is therefore asked
// again after such a run, without waiting for another merge: after 30 minutes, or after a day when run after run failed.
import type { DatabaseSync } from 'node:sqlite';
import { ENV_FAILED_CAP } from '../../shared/flow.ts';
import type { Runs } from '../../shared/presets.ts';
import type { Effort, LookPayload, RoleInfo, RoleJobResult, Tier } from '../../shared/runner-api.ts';
import { DEFAULT_EVERY_N_MERGES, scheduleDue, scheduleGapMs } from '../../shared/schedule.ts';
import type { ScheduleFacts } from '../../shared/schedule.ts';
import type { EngineContext, Outbox } from './context.ts';
import type { EndedLimitedJob } from './hold.ts';
import { personInstructions } from './instructions.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { openJobs } from './machine-failed.ts';
import { modelFor } from './payload.ts';
import { FINDINGS_SCHEMA, applyFindings, buildFindingsPrompt, findingsGoTo } from './roles/findings.ts';
import { readSampleMarker } from './sample-projects.ts';
import { scheduleFacts } from './schedule-facts.ts';
import { storedList } from './stored-list.ts';
import { OWN_WAY, looksAround } from './team.ts';

/** The most one look-around may take and cost. */
export const LOOK_MAX_SECONDS = 10 * 60;
export const LOOK_MAX_USD = 2;
/** How long an answer that made nothing stands, when nothing is merged. */
const ASK_AGAIN_MS = 24 * 60 * 60_000;
/** The least time between two looks for a low supply that the person's finds cannot fill. */
const UNFILLABLE_GAP_MS = 24 * 60 * 60_000;
/** How long after a run that brought no answer the person is asked again, when nothing new is merged. */
const RETRY_MS = 30 * 60_000;
/** The same wait after ENV_FAILED_CAP such runs in a row. */
const CAPPED_RETRY_MS = 24 * 60 * 60_000;
/** A person of a checking loop who has been due for longer than this goes before a new build (claim.ts). */
export const LOOK_OVERDUE_MS = 12 * 60 * 60_000;
/** The most changed paths a job names, the newest merge first. */
const MAX_FILES = 500;
/** A look job belongs to no task, so it has no task's priority. */
const LOOK_JOB_PRIORITY = 0;
/** The look-around jobs. */
export const LOOK_JOBS = "kind='role' AND json_extract(payload,'$.role_name')='look'";
/** A look job that ended with an answer, usable or not. */
const ANSWERED = "state='done' AND coalesce(json_extract(result,'$.outcome'),'') NOT IN ('limit','env_failed')";

/** How many look jobs of the project are open (queued, or leased to a machine). */
export function openLookJobs(db: DatabaseSync, projectId: string): number {
  return openJobs(db, projectId, LOOK_JOBS);
}

/** The open look jobs of people of a checking loop. Such a look takes a slot of the machine, but no engineer of another loop. */
export function openCheckLooks(db: DatabaseSync, projectId: string): number {
  return openJobs(db, projectId, `${LOOK_JOBS} AND json_extract(payload,'$.person_id') IN (SELECT p.id FROM people p JOIN loops l ON l.id = p.loop_id WHERE l.job='check')`);
}

/** A person who is due, with what they work with. `check` names their checking loop. */
export interface Looker { id: string; role: RoleInfo; check: { loop: string; overdue: boolean } }

interface PersonRow {
  id: string; may: string; model_id: string | null; model_tier: Tier; effort: Effort; kind: string | null; models: string | null;
  loop: string; wakes: Runs; wakes_arg: number | null; asked_at: number | null; asked_people: string | null; started_at: number | null; of_team: number; building: number;
}

/** What a person is judged by: their loop's rule, and what a team's own loop adds to it. */
interface Rule {
  id: string; runs: Runs; runs_arg: number | null;
  /** When this person was last asked to look around; null when they were not. Only a rule that looks when asked reads it. */
  askedAt: number | null;
  /** False when the rule has to do without merges, because nobody may change code. */
  codes: boolean;
  /** Does a daily look wait for something merged since the last one? */
  waitsForMerge: boolean;
  /** Does the rule wait for a supply that what this person finds cannot add to? */
  unfillable: boolean;
  /** Does the rule wait for little left to build, with a person whose finds become tasks? */
  filesForQueue: boolean;
}

/**
 * scheduleFacts as they were at `at`: what was merged later did not count yet. The queue and the ideas are as they are now,
 * since their past is not kept.
 */
function factsAt(db: DatabaseSync, projectId: string, at: number, lastRunAt: number | null): ScheduleFacts {
  const facts = scheduleFacts(db, projectId, at, lastRunAt);
  const later = scheduleFacts(db, projectId, at, at);
  return { ...facts, mergesSince: facts.mergesSince - later.mergesSince, changesSince: facts.changesSince - later.changesSince };
}

/** One person's newest look job that fits `where`. `found` is how many tasks or ideas its answer made. */
function lastLook(db: DatabaseSync, projectId: string, personId: string, where = '1') {
  return db.prepare(`SELECT id, created_at, state IN ('queued','leased') AS open, (${ANSWERED}) AS answered, json_extract(result,'$.found') AS found FROM jobs
    WHERE project_id=? AND ${LOOK_JOBS} AND json_extract(payload,'$.person_id')=? AND ${where} ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(projectId, personId) as { id: string; created_at: number; open: number; answered: number; found: unknown } | undefined;
}

/** How many tasks of the project still wait to be sorted. */
const unsortedTasks = (db: DatabaseSync, projectId: string): number =>
  (db.prepare("SELECT count(*) AS n FROM tasks WHERE project_id=? AND stage='triage'").get(projectId) as { n: number }).n;

/**
 * Is none of the `found` tasks left that the person's look of `lookedAt` made: each put off, dropped or gone with Undo? Which
 * they are is in the event of that answer (roles/findings.ts). Without the event, or with a list that does not name all of
 * them, the answer is no. A task has the time of its event, so a later task that got the number of one taken back is not it.
 */
function findsGone(db: DatabaseSync, projectId: string, personId: string, lookedAt: number, found: unknown): boolean {
  const event = db.prepare(`SELECT at, json_extract(data,'$.ids') AS ids FROM events
    WHERE project_id=? AND at >= ? AND actor_id=? AND text_code='findings_tasks' ORDER BY at DESC, rowid DESC LIMIT 1`)
    .get(projectId, lookedAt, personId) as { at: number; ids: string | null } | undefined;
  const ids = storedList(event?.ids);
  if (!event || ids.length !== found) return false;
  const left = db.prepare("SELECT 1 FROM tasks WHERE id=? AND project_id=? AND created_at=? AND stage NOT IN ('held','dropped')");
  return ids.every((id) => left.get(id, projectId, event.at) === undefined);
}

/**
 * Did the person's last ENV_FAILED_CAP runs all end without an answer? A usage limit neither counts nor ends the row: the
 * provider's own hold already covers it.
 */
function failedRunAfterRun(db: DatabaseSync, projectId: string, personId: string): boolean {
  const rows = db.prepare(`SELECT (${ANSWERED}) AS answered FROM jobs
    WHERE project_id=? AND ${LOOK_JOBS} AND json_extract(payload,'$.person_id')=? AND state IN ('done','failed','lost')
      AND coalesce(json_extract(result,'$.outcome'),'')<>'limit' ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(projectId, personId, ENV_FAILED_CAP) as { answered: number }[];
  return rows.length === ENV_FAILED_CAP && rows.every((r) => !r.answered);
}

/** How long after a run that brought no answer the person is asked again. */
const retryWait = (db: DatabaseSync, projectId: string, personId: string): number =>
  failedRunAfterRun(db, projectId, personId) ? CAPPED_RETRY_MS : RETRY_MS;

/** From when a person whose look of `lookedAt` brought no answer is asked again. */
const retryAt = (db: DatabaseSync, projectId: string, personId: string, lookedAt: number): number =>
  lookedAt + retryWait(db, projectId, personId);

/**
 * When the wait of a person whose newest look ended without an answer is over, and the limit that look hit (`limited`; not
 * there after a failure of the machine). Undefined for a person whose newest look is open or answered, or who has none. The
 * hold of a limit may last longer (hold.ts), which is not counted here. Reads only.
 */
export function nextTry(db: DatabaseSync, projectId: string, personId: string): { at: number; limited?: EndedLimitedJob } | undefined {
  const last = lastLook(db, projectId, personId);
  if (!last || last.open || last.answered) return undefined;
  const limited = db.prepare(`SELECT id AS job_id, json_extract(payload,'$.role.provider_kind') AS kind, json_extract(payload,'$.person_id') AS person_id,
      json_extract(payload,'$.provider_id') AS provider_id, ended_at, json_extract(result,'$.limit.resets_at') AS resets_at, json_extract(result,'$.limit.window') AS window
    FROM jobs WHERE id=? AND json_extract(result,'$.outcome')='limit'`).get(last.id) as EndedLimitedJob | undefined;
  return { at: retryAt(db, projectId, personId, last.created_at), limited };
}

/** Is the ask of `askedAt` still open for this person: has no look of theirs that started since brought an answer? */
function stillToLook(db: DatabaseSync, projectId: string, personId: string, askedAt: number): boolean {
  const looked = lastLook(db, projectId, personId, ANSWERED);
  return !looked || looked.created_at < askedAt;
}

/**
 * The people of a loop who still have to look for its ask of `askedAt`: those the ask covers (`askedPeople`, as stored) who
 * work there now and may look around. `looking` is true for one whose look is open now. None when the loop was never asked,
 * or when the list cannot be read. Reads only.
 */
export function askedLookers(db: DatabaseSync, projectId: string, loopId: string, askedAt: number | null, askedPeople: string | null): { id: string; looking: boolean }[] {
  if (askedAt === null) return [];
  const covered = new Set(storedList(askedPeople));
  const people = db.prepare('SELECT id, may, template FROM people WHERE project_id=? AND loop_id=? AND working=1')
    .all(projectId, loopId) as { id: string; may: string; template: string }[];
  return people.filter((p) => covered.has(p.id) && looksAround(p) && stillToLook(db, projectId, p.id, askedAt))
    .map((p) => ({ id: p.id, looking: lastLook(db, projectId, p.id)?.open === 1 }));
}

/**
 * A rule that looks when asked: due when the person was asked, by `now`, and has not looked for that ask. A look
 * for it that ended without an answer is tried again after the usual wait.
 */
function dueForAsk(db: DatabaseSync, projectId: string, p: Rule, now: number): boolean {
  if (p.askedAt === null || p.askedAt > now || !stillToLook(db, projectId, p.id, p.askedAt)) return false;
  const last = lastLook(db, projectId, p.id);
  if (!last) return true;
  if (last.open) return false;
  return last.created_at < p.askedAt || now >= retryAt(db, projectId, p.id, last.created_at);
}

/**
 * The newest run ended without an answer, so nobody looked at what it was made for. Is the schedule still due, counted from
 * the last answer (from the beginning when there is none), and has the wait after the newest run passed?
 */
function askAfterNoAnswer(db: DatabaseSync, projectId: string, p: Rule, now: number): boolean {
  const last = lastLook(db, projectId, p.id);
  if (!last || last.open || last.answered) return false;
  if (now < retryAt(db, projectId, p.id, last.created_at)) return false;
  const looked = lastLook(db, projectId, p.id, ANSWERED);
  return scheduleDue(p, factsAt(db, projectId, now, looked?.created_at ?? null));
}

/** Was something merged after `after`, and by `now`? */
const mergedSince = (db: DatabaseSync, projectId: string, after: number, now: number): boolean =>
  db.prepare('SELECT 1 FROM tasks WHERE project_id=? AND merged_at > ? AND merged_at <= ? LIMIT 1').get(projectId, after, now) !== undefined;

/**
 * The rule a person runs on today. Without `codes` nothing is merged, so a rule that runs on changes or merges runs daily.
 */
const runsOf = (p: Rule): Runs => (!p.codes && (p.runs === 'every_change' || p.runs === 'every_n_merges') ? 'daily' : p.runs);

/**
 * Is it this person's time? A rule that looks when asked is judged by the ask alone (dueForAsk). Without `codes`, a person
 * who runs on a change or after some merges runs daily. A daily run with `waitsForMerge` waits for something merged since the person last looked. After an answer that made nothing, they are left
 * alone until something is merged or a day has passed. A person who runs on a change or after some merges, and is not due
 * since their newest run, is judged once more from their last answer if that run brought none (askAfterNoAnswer).
 */
function isDue(db: DatabaseSync, projectId: string, p: Rule, now: number): boolean {
  if (p.runs === 'on_ask') return dueForAsk(db, projectId, p, now);
  const last = lastLook(db, projectId, p.id);
  if (p.unfillable && last && now - last.created_at < UNFILLABLE_GAP_MS) return false;
  const onMerges = p.runs === 'every_change' || p.runs === 'every_n_merges';
  const runs = runsOf(p);
  const facts = factsAt(db, projectId, now, last?.created_at ?? null);
  if (p.filesForQueue) facts.readyTasks += unsortedTasks(db, projectId);
  if (!scheduleDue({ runs, runs_arg: p.runs_arg }, facts)) {
    return p.codes && onMerges && askAfterNoAnswer(db, projectId, p, now);
  }
  if (!last) return true;
  const madeNothing = last.answered === 1
    && (!(typeof last.found === 'number' && last.found > 0) || (p.filesForQueue && findsGone(db, projectId, p.id, last.created_at, last.found)));
  if (madeNothing && now - last.created_at < ASK_AGAIN_MS && !mergedSince(db, projectId, last.created_at, now)) return false;
  if (p.waitsForMerge && p.runs === 'daily') {
    const looked = lastLook(db, projectId, p.id, ANSWERED);
    if (looked && !mergedSince(db, projectId, looked.created_at, now)) return false;
  }
  return true;
}

/**
 * Has a person who is due now been due for more than LOOK_OVERDUE_MS? Then they were due that long ago already, the loop
 * was running since before that, and they have not looked since. So it is true once per wake: a look ends it.
 */
function overdue(db: DatabaseSync, projectId: string, p: Rule, startedAt: number | null, now: number): boolean {
  const then = now - LOOK_OVERDUE_MS - 1;
  if (startedAt !== null && startedAt > then) return false;
  const last = lastLook(db, projectId, p.id);
  return !(last && last.created_at > then) && isDue(db, projectId, p, then);
}

/**
 * The people of a project who may be asked to look around, each with the rule they are judged by, the one who has waited
 * longest first: working people of a running checking loop who may read or add tasks. Never the engineers, the reviewer,
 * the lead or the product manager, and nobody of a sample project.
 */
function checkers(db: DatabaseSync, projectId: string): { p: PersonRow; rule: Rule }[] {
  if (readSampleMarker(db)?.projects.includes(projectId)) return [];
  const people = db.prepare(`SELECT p.id, p.may, p.model_id, p.model_tier, p.effort, v.kind, v.models, l.id AS loop, l.wakes, l.wakes_arg, l.asked_at, l.asked_people, l.started_at, l.of_team,
      EXISTS (SELECT 1 FROM loops b WHERE b.id = p.project_id AND b.state='running') AS building
    FROM people p JOIN loops l ON l.id = p.loop_id AND l.job='check' AND l.state='running' LEFT JOIN providers v ON v.id = p.provider_id
    WHERE p.project_id=? AND p.working=1 AND p.may IN ('read','tasks') AND p.template NOT IN (${OWN_WAY.map(() => '?').join(',')})
    ORDER BY (SELECT max(created_at) FROM jobs WHERE project_id=p.project_id AND ${LOOK_JOBS} AND json_extract(payload,'$.person_id')=p.id), p.sort, p.id`)
    .all(projectId, ...OWN_WAY) as unknown as PersonRow[];
  if (!people.length) return [];
  const someoneCodes = db.prepare("SELECT 1 FROM people WHERE project_id=? AND working=1 AND may='code' LIMIT 1").get(projectId) !== undefined;
  return people.map((p) => {
    const codes = p.of_team !== 1 || someoneCodes;
    const to = findingsGoTo(p);
    const rule: Rule = {
      id: p.id, runs: p.wakes, runs_arg: p.wakes_arg, askedAt: storedList(p.asked_people).includes(p.id) ? p.asked_at : null, codes, waitsForMerge: p.of_team === 1 && p.building === 1 && codes,
      unfillable: p.wakes === 'queue_low' && to === 'ideas', filesForQueue: p.wakes === 'queue_low' && to === 'tasks',
    };
    return { p, rule };
  });
}

/** The people of a project who are due to look around, by their loop's rule, the one who has waited longest first. */
export function dueLookers(db: DatabaseSync, projectId: string, now: number): Looker[] {
  return checkers(db, projectId).flatMap(({ p, rule }): Looker[] => {
    if (!isDue(db, projectId, rule, now)) return [];
    const role: RoleInfo = { provider_kind: p.kind, model: p.model_id ?? modelFor(p.kind, p.models, p.model_tier) ?? null, tier: p.model_tier, effort: p.effort };
    return [{ id: p.id, role, check: { loop: p.loop, overdue: overdue(db, projectId, rule, p.started_at, now) } }];
  });
}

/**
 * The people of one checking loop who wait for a retry: their newest look ended without an answer, the wait after it
 * (nextTry) is not over, and they become due at its end, not before. A rule that counts its own time from that look, as every
 * so many minutes does, can be due sooner; such a person waits for their moment and not for the retry. Reads only.
 */
export function retryLookers(db: DatabaseSync, projectId: string, loopId: string, now: number): { id: string }[] {
  return checkers(db, projectId).flatMap(({ p, rule }) => {
    if (p.loop !== loopId) return [];
    const next = nextTry(db, projectId, p.id);
    // Not due just before its end also says not due now: with the same data, who is due stays due.
    return next && next.at > now && !isDue(db, projectId, rule, next.at - 1) && isDue(db, projectId, rule, next.at) ? [{ id: p.id }] : [];
  });
}

/**
 * Who of one checking loop looks next: with `at` when that time is known, else `wakes` says what they wait for, with `n`
 * the merged tasks still missing for a rule that counts them.
 */
export interface NextLook { id: string; wakes: Runs; at?: number; n?: number }

/** The next time, after `now`, at which the person is due with today's data; undefined when something has to happen first. */
function nextTime(db: DatabaseSync, projectId: string, p: Rule, now: number): number | undefined {
  const last = lastLook(db, projectId, p.id);
  if (!last) return undefined;
  const gap = scheduleGapMs({ runs: runsOf(p), runs_arg: p.runs_arg });
  return [gap, ASK_AGAIN_MS, UNFILLABLE_GAP_MS].flatMap((ms) => (ms === undefined ? [] : [last.created_at + ms]))
    .sort((a, b) => a - b).find((at) => at > now && isDue(db, projectId, p, at));
}

/**
 * The person of one checking loop who looks next, asked when nobody in it is due now. One with a time goes before one
 * without. `heldUntil` says until when a person may not work at all (0 when nothing holds them, Infinity when the end is not
 * known); it delays a time, and never makes one. Not for a loop that looks when asked. Reads only.
 */
export function nextLook(db: DatabaseSync, projectId: string, loopId: string, now: number, heldUntil: (personId: string) => number): NextLook | undefined {
  const looks = checkers(db, projectId).filter(({ p }) => p.loop === loopId).map(({ rule }): NextLook => {
    const wakes = runsOf(rule);
    const at = nextTime(db, projectId, rule, now);
    if (at !== undefined) return { id: rule.id, wakes, at: Math.max(at, heldUntil(rule.id)) };
    if (wakes !== 'every_n_merges') return { id: rule.id, wakes };
    const looked = lastLook(db, projectId, rule.id, ANSWERED);
    const merged = factsAt(db, projectId, now, looked?.created_at ?? null).mergesSince;
    return { id: rule.id, wakes, n: Math.max(1, (rule.runs_arg ?? DEFAULT_EVERY_N_MERGES) - merged) };
  });
  const order = (l: NextLook) => (l.at === undefined ? 2 : l.at === Infinity ? 1 : 0);
  return looks.sort((a, b) => order(a) - order(b) || (order(a) === 0 ? a.at! - b.at! : 0))[0];
}

/** The paths of what was merged after `since`, the newest merge first. None for a person who never looked: there is no "since". */
function filesMergedSince(db: DatabaseSync, projectId: string, since: number): string[] {
  if (since === 0) return [];
  const rows = db.prepare(`SELECT a.files_changed FROM tasks t JOIN attempts a ON a.task_id = t.id AND a.outcome='merged'
    WHERE t.project_id=? AND t.merged_at > ? ORDER BY t.merged_at DESC, t.seq DESC, a.n DESC`).all(projectId, since) as { files_changed: string }[];
  return [...new Set(rows.flatMap((r) => storedList(r.files_changed)))].slice(0, MAX_FILES);
}

/** Makes the look job of one person and leases it to the machine at once. Returns null when the person is gone. */
export function startLookJob(ctx: EngineContext, projectId: string, person: Looker, machineId: string): JobRow | null {
  const { db } = ctx;
  const since = lastLook(db, projectId, person.id, ANSWERED)?.created_at ?? 0;
  const prompt = buildFindingsPrompt(db, person.id, since);
  if (prompt === null) return null;
  const project = db.prepare('SELECT id, key, name, repo_url, main_branch FROM projects WHERE id=?').get(projectId) as unknown as LookPayload['project'];
  const instructions = personInstructions(db, person.id);
  const payload: LookPayload = {
    kind: 'role', role_name: 'look', person_id: person.id, project, prompt, schema: FINDINGS_SCHEMA, role: person.role, max_seconds: LOOK_MAX_SECONDS, max_usd: LOOK_MAX_USD,
    files: filesMergedSince(db, projectId, since),
    ...(instructions ? { instructions } : {}),
  };
  const now = ctx.now();
  const id = createJob(db, { kind: 'role', projectId, machineId, priority: LOOK_JOB_PRIORITY, payload }, now);
  leaseJob(db, id, now, ctx.leaseMs);
  return getJob(db, id)!;
}

/** The person a stored payload names, or undefined for anything else, so that a damaged row never throws. */
function personOf(payload: string): string | undefined {
  try {
    const id = (JSON.parse(payload) as { person_id?: unknown } | null)?.person_id;
    return typeof id === 'string' ? id : undefined;
  } catch { return undefined; }
}

type Done = { result: RoleJobResult } | { error: string };

/**
 * A look job ended. A good answer is applied (roles/findings.ts makes the tasks or ideas, or refuses it), and how many came of
 * it is kept in the job's result; a run that gave no usable answer made none. A limit, a failure of the machine or a failed job
 * writes nothing. Call inside the transaction that ended the job.
 */
export function finishLook(ctx: EngineContext, ob: Outbox, job: JobRow, done: Done): void {
  if (!('result' in done)) return;
  const { result } = done;
  if (result.outcome !== 'ok' && result.outcome !== 'error') return;
  let found = 0;
  const personId = personOf(job.payload);
  if (result.outcome === 'ok' && personId !== undefined) {
    // The screens are told through the outbox of the whole finish, so only after it has committed.
    const applied = applyFindings(ctx.db, personId, result.answer, { now: ctx.now(), publish: (m) => ob.add(m.topic, m.project) });
    if (applied.ok) found = applied.ids.length;
  }
  ctx.db.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify({ ...result, found }), job.id);
}
