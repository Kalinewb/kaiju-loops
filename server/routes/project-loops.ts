// A project's loops (docs/PRODUCT.md, "Projects and loops"): list them in order with the Build loop first, add, change,
// start, stop and remove one. A project has one Build loop, the row whose id is the project's id. A 'maintain' loop is
// awake all the time it runs; a 'check' loop wakes at a moment. A loop's project is always read from its stored row.
// Start and stop are those of server/routes/loops.ts. A check loop whose moment is 'on_ask' is asked here: the time and who
// works in it are stored, and the engine hands out the looks (server/engine/look-job.ts). A change of the loop's moment drops
// the ask. Every change writes one undo line and tells the open screens.
//
// The team of a loop is given as jobs with a count. Nobody is deleted by a change: a job the list does not name rests.
// Somebody who only looks around works in a loop that checks, so no other loop takes such a person. A team's checking loop
// that was left with nobody (by an Undo) is not listed: there is nothing in it to start or pause.
// Removing a loop takes its people with it, except those a task, a rule or past work names: they move to the Build loop
// and rest. Its tasks, attempts and history stay. Undo brings back the loop and its people with the same ids.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { LoopJob } from '../../shared/loop-work.ts';
import type { LoopPerson, LoopState, LoopWakes, ProjectLoopEntry, ProjectLoopsAnswer } from '../../shared/loops.ts';
import { PERSON_TEMPLATES } from '../../shared/presets.ts';
import { SETUP, defaultsOf, isShown, validateChange } from '../../shared/setup-schema.ts';
import type { Problem, TeamMember } from '../../shared/setup-schema.ts';
import { words } from '../../shared/words.ts';
import type { PROJECT_LOOP_REFUSAL_CODES } from '../../shared/words.ts';
import { record, registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { transaction } from '../db.ts';
import { heldReviews, localTime, lookBlock, paceHold } from '../engine/claim.ts';
import type { EngineContext } from '../engine/context.ts';
import { limitedJobHold, personProvider, providerHold, providerHolds, providerOfWork } from '../engine/hold.ts';
import type { ProviderHold, WorkProvider } from '../engine/hold.ts';
import { LOOK_JOBS, askedLookers, dueLookers, nextLook, nextTry, openLookJobs, retryLookers } from '../engine/look-job.ts';
import { addLoopPerson, insertLoop, looksAround } from '../engine/team.ts';
import type { Env } from '../http/guard.ts';
import { HttpError, jsonObject } from '../http/errors.ts';
import { refusal } from '../http/refusal.ts';
import { currentReason, moveLoop } from './loops.ts';
import { inUse, personInLoopUndo } from './people.ts';
import { projectOf } from './project-of.ts';

/** The values of a loop this file changes; each is a column of `loops`. */
interface Values {
  name: string; job: LoopJob; wakes: LoopWakes; wakes_arg: number | null;
  goal: string; week_share: number; engineers_max: number; reserve_pct: number;
}
const EDITABLE = ['name', 'job', 'wakes', 'wakes_arg', 'goal', 'week_share', 'engineers_max', 'reserve_pct'] as const;

const JOBS: readonly string[] = ['build', 'maintain', 'check'] satisfies LoopJob[];
const WAKES: readonly string[] = ['always', 'every_change', 'every_n_merges', 'daily', 'on_ask', 'queue_low', 'ideas_low', 'every_minutes'] satisfies LoopWakes[];
/** The moments that take a number, each with the one used when none is sent (as a person's schedule does). */
const WAKES_NUMBER: Partial<Record<LoopWakes, number>> = { every_n_merges: 5, every_minutes: 10 };
const NAME_MAX = 60;
const BODY_MAX = 16 * 1024;
const RESERVE_DEFAULT = 20;

const busy = (state: unknown): boolean => state === 'running' || state === 'stopping';

// ---------- what is sent ----------

const no = (code: (typeof PROJECT_LOOP_REFUSAL_CODES)[number] | 'loop_share_hidden') => refusal(400, code);

/** A refusal in the schema's own code and wordings. */
function refused(errors: Record<string, Problem>): never {
  const [field, problem] = Object.entries(errors)[0];
  throw new HttpError(400, problem.plain, { field, code: problem.code, tech: problem.tech });
}

/**
 * The loop's values after the sent change, or a refusal. `current` is what is stored, or for a new loop what it starts
 * with (name '' and no job); `build` says that this is the project's Build loop. `people` is left out when not sent.
 */
function checked(body: Record<string, unknown>, current: Omit<Values, 'job'> & { job: LoopJob | null }, build: boolean): { values: Values; people?: TeamMember[] } {
  const has = (key: string) => Object.hasOwn(body, key);
  if (Object.keys(body).some((k) => k !== 'people' && !(EDITABLE as readonly string[]).includes(k))) throw no('loop_unknown_field');

  const name = has('name') ? (typeof body.name === 'string' ? body.name.trim() : '') : current.name;
  if (!name) throw no('loop_no_name');
  if (name.length > NAME_MAX) throw no('loop_name_long');

  const job = (has('job') ? body.job : current.job) as LoopJob;
  if (!JOBS.includes(job)) throw no('loop_bad_job');
  if (build && job !== 'build') throw no('loop_build_job_fixed');
  if (!build && job === 'build') throw no('loop_second_build');

  if (has('wakes') && !WAKES.includes(body.wakes as string)) throw no('loop_bad_wakes');
  // Only a loop that checks has a moment to choose, so the others are 'always' unless another is asked for (and refused).
  const wakes = (has('wakes') ? body.wakes : job === 'check' ? current.wakes : 'always') as LoopWakes;
  if (job === 'check' && wakes === 'always') throw no('loop_check_needs_moment');
  if (job !== 'check' && wakes !== 'always') throw no('loop_only_always');

  const usual = WAKES_NUMBER[wakes];
  let wakesArg = usual === undefined ? null : wakes === current.wakes ? current.wakes_arg : usual;
  if (has('wakes_arg') && !(usual === undefined && body.wakes_arg === null)) {
    if (usual === undefined) throw no('loop_wakes_arg_unused');
    const n = body.wakes_arg;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10_000) throw no('loop_bad_wakes_arg');
    wakesArg = n;
  }

  const limits = validateChange('loop', Object.fromEntries(['goal', 'week_share', 'engineers_max'].filter(has).map((k) => [k, body[k]])));
  if (!limits.ok) refused(limits.errors);
  const merged = { goal: current.goal, week_share: current.week_share, engineers_max: current.engineers_max, ...limits.change } as Pick<Values, 'goal' | 'week_share' | 'engineers_max'>;
  // As on the loop's settings: a value the chosen goal hides would be stored and never shown.
  const share = SETUP.loop.fields.find((f) => f.key === 'week_share')!;
  if (merged.week_share !== current.week_share && !isShown('loop', share, merged)) throw no('loop_share_hidden');

  let reserve = current.reserve_pct;
  if (has('reserve_pct')) {
    const n = body.reserve_pct;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 50) throw no('loop_bad_reserve');
    if (build && n !== current.reserve_pct) throw no('loop_build_reserve');
    reserve = n;
  }

  let people: TeamMember[] | undefined;
  if (has('people')) {
    // The same list a preset holds, except that a loop may have nobody.
    if (Array.isArray(body.people) && body.people.length === 0) people = [];
    else {
      const team = validateChange('preset', { people: body.people });
      if (!team.ok) refused(team.errors);
      people = team.change.people as TeamMember[];
    }
  }
  return { values: { name, job, wakes, wakes_arg: wakesArg, ...merged, reserve_pct: reserve }, ...(people && { people }) };
}

// ---------- the rows ----------

type StoredLoop = Values & { id: string; project_id: string; state: LoopState; asked_at: number | null; asked_people: string | null };

/** The columns that hold a loop's ask; both are NULL when there is none. */
const ASK = ['asked_at', 'asked_people'] as const;

function find(db: DatabaseSync, id: string): StoredLoop {
  const row = db.prepare('SELECT * FROM loops WHERE id=?').get(id) as StoredLoop | undefined;
  if (!row) throw refusal(404, 'loop_gone');
  return { ...row };
}

/** The loop's people, in order. One with no loop belongs to the Build loop. */
const peopleOf = (db: DatabaseSync, projectId: string, loopId: string) =>
  db.prepare('SELECT id, name, template, count, working FROM people WHERE project_id=?1 AND coalesce(loop_id, project_id)=?2 ORDER BY sort, rowid')
    .all(projectId, loopId) as unknown as (Omit<LoopPerson, 'working'> & { working: number })[];

/** People by id, each as their whole stored row, or null when the person is not there. */
type Team = Record<string, Row | null>;
const readTeam = (db: DatabaseSync, ids: Iterable<string>, recorded?: Team): Team =>
  Object.fromEntries([...ids].map((id) => [id, personInLoopUndo.read(db, id, recorded?.[id])]));

/**
 * Makes the loop's team the listed jobs. A job nobody in the loop has is added. When the working count of a job differs,
 * its first person gets the count and works, and others with that job rest. A ready-made job the list leaves out rests;
 * a person with a job of the owner's own, which the list cannot name, is left alone. Returns each touched person before
 * and after.
 */
function setTeam(db: DatabaseSync, projectId: string, loopId: string, team: TeamMember[]): { before: Team; after: Team } {
  const have = peopleOf(db, projectId, loopId);
  const was = readTeam(db, have.map((p) => p.id));
  const added: string[] = [];
  const rest = db.prepare('UPDATE people SET working=0 WHERE id=?');
  for (const m of team) {
    const same = have.filter((p) => p.template === m.template);
    if (!same.length) added.push(addLoopPerson(db, projectId, loopId, m.template, m.count));
    else if (same.reduce((n, p) => n + (p.working ? p.count : 0), 0) !== m.count) {
      db.prepare('UPDATE people SET working=1, count=? WHERE id=?').run(m.count, same[0].id);
      for (const p of same.slice(1)) rest.run(p.id);
    }
  }
  for (const p of have) if (Object.hasOwn(PERSON_TEMPLATES, p.template) && !team.some((m) => m.template === p.template)) rest.run(p.id);

  const before: Team = {};
  const after: Team = {};
  for (const [id, person] of Object.entries(readTeam(db, [...Object.keys(was), ...added]))) {
    if (JSON.stringify(person) === JSON.stringify(was[id] ?? null)) continue;
    before[id] = was[id] ?? null;
    after[id] = person;
  }
  return { before, after };
}

/** Refuses, inside the change's transaction, a loop that does not check and has a working person who only looks around. */
function refuseIdleLookers(db: DatabaseSync, projectId: string, loopId: string, job: LoopJob): void {
  if (job === 'check') return;
  const rows = db.prepare('SELECT may, template FROM people WHERE project_id=?1 AND coalesce(loop_id, project_id)=?2 AND working=1')
    .all(projectId, loopId) as { may: string; template: string }[];
  if (rows.some(looksAround)) throw no('loop_people_need_check');
}

// ---------- Undo ----------

/** Its own undo table name: a start or a stop of any loop is a line of the 'loops' table (server/routes/loops.ts). */
const UNDO_TABLE = 'project_loops';

/**
 * One side of an undo line. A change holds the loop's editable values and the people it touched. Adding and removing a
 * loop are `whole`: the loop's entire row (null when it is not there) and everyone in it; a removal also names the
 * attempts that were the loop's, which lose that name while it is gone.
 */
interface Snapshot extends Row { whole?: true; loop: Row | null; team: Team; attempts?: string[] }

const rowOf = (db: DatabaseSync, id: string): Row | null => {
  const row = db.prepare('SELECT * FROM loops WHERE id=?').get(id) as Row | undefined;
  return row ? { ...row } : null;
};
const pick = (row: Row, keys: readonly string[]): Row => Object.fromEntries(keys.map((k) => [k, row[k]]));
const idsIn = (db: DatabaseSync, loopId: string): string[] =>
  (db.prepare('SELECT id FROM people WHERE loop_id=? ORDER BY sort, rowid').all(loopId) as { id: string }[]).map((p) => p.id);

/** The loop as it is now, in the shape of the recorded side. */
function readSnapshot(db: DatabaseSync, id: string, recorded?: Row | null): Snapshot | null {
  if (!recorded) return null;
  const want = recorded as Snapshot;
  const row = rowOf(db, id);
  // Someone who joined the loop since counts as a change: removing it would take them out of it.
  const ids = new Set([...Object.keys(want.team), ...(want.whole ? idsIn(db, id) : [])]);
  return {
    ...(want.whole && { whole: true as const }),
    loop: row && want.loop ? pick(row, Object.keys(want.loop)) : row,
    team: readTeam(db, ids, want.team),
    ...(want.attempts && { attempts: want.attempts }),
  };
}

function writeSnapshot(db: DatabaseSync, id: string, row: Row | null): void {
  const { loop, team, attempts } = row as Snapshot;
  const writeTeam = () => { for (const [person, to] of Object.entries(team)) personInLoopUndo.write(db, person, to); };
  if (loop === null) {
    writeTeam(); // first, so that removing the loop does not blank the loop of those who stay
    db.prepare('DELETE FROM loops WHERE id=?').run(id);
    return;
  }
  const now = rowOf(db, id);
  // The line of an ask holds no job, so it changes none.
  if (now && 'job' in loop && now.job !== loop.job && busy(now.state)) throw refusal(409, 'loop_job_running');
  const cols = Object.keys(loop);
  const values = cols.map((c) => loop[c] as SQLInputValue);
  try {
    if (now) db.prepare(`UPDATE loops SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, id);
    else db.prepare(`INSERT INTO loops (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`).run(...values);
  } catch { throw refusal(409, 'restore_need_gone'); }
  writeTeam();
  const back = db.prepare('UPDATE attempts SET loop_id=? WHERE id=? AND loop_id IS NULL');
  for (const attempt of attempts ?? []) back.run(id, attempt);
}
registerUndoable(UNDO_TABLE, { topic: 'loops', read: readSnapshot, write: writeSnapshot });

/** Removes a stopped loop that is not the Build loop; answers the two sides of its undo line. */
function remove(db: DatabaseSync, loop: StoredLoop): { before: Snapshot; after: Snapshot } {
  const members = idsIn(db, loop.id);
  const attempts = (db.prepare('SELECT id FROM attempts WHERE loop_id=? ORDER BY rowid').all(loop.id) as { id: string }[]).map((a) => a.id);
  const before: Snapshot = { whole: true, loop: rowOf(db, loop.id), team: readTeam(db, members), attempts };
  // Who is named by a task, a rule or past work stays: they move to the Build loop and rest.
  const move = db.prepare('UPDATE people SET loop_id=(SELECT id FROM loops WHERE id=?), working=0 WHERE id=?');
  for (const id of members) {
    if (inUse(db, id)) move.run(loop.project_id, id);
    else db.prepare('DELETE FROM people WHERE id=?').run(id);
  }
  db.prepare('DELETE FROM loops WHERE id=?').run(loop.id);
  return { before, after: { whole: true, loop: null, team: readTeam(db, members) } };
}

// ---------- the routes ----------

type ViewRow = StoredLoop & Parameters<typeof currentReason>[1] & { of_team: number; machine_id: string | null };

const SELECT = `SELECT l.*, p.setup_state, p.machine_id, m.name AS machine, m.engineer_slots, m.state AS machine_state, m.last_seen_at AS machine_seen_at,
  l.state_reason_code AS code, l.state_reason_tech AS tech, l.state_reason_plain AS plain
  FROM loops l JOIN projects p ON p.id=l.project_id LEFT JOIN machines m ON m.id=p.machine_id`;

/** The working people in the loop who may look around. */
const lookersOf = (db: DatabaseSync, projectId: string, loopId: string): { id: string }[] =>
  (db.prepare('SELECT id, may, template FROM people WHERE project_id=? AND loop_id=? AND working=1')
    .all(projectId, loopId) as { id: string; may: string; template: string }[]).filter(looksAround);

const looksOnAsk = (loop: Pick<StoredLoop, 'job' | 'wakes'>): boolean => loop.job === 'check' && loop.wakes === 'on_ask';

/** Is a look of one of the loop's own people queued or running? */
const lookOpen = (db: DatabaseSync, projectId: string, loopId: string): boolean =>
  db.prepare(`SELECT 1 FROM jobs WHERE project_id=? AND ${LOOK_JOBS} AND state IN ('queued','leased')
    AND json_extract(payload,'$.person_id') IN (SELECT id FROM people WHERE loop_id=?) LIMIT 1`).get(projectId, loopId) !== undefined;

/** The people who still have to look for the loop's last ask; none for a loop with another moment. */
const askOpen = (db: DatabaseSync, loop: StoredLoop) =>
  looksOnAsk(loop) ? askedLookers(db, loop.project_id, loop.id, loop.asked_at, loop.asked_people) : [];

/**
 * What holds a person's work back now, asked as the claim asks it (lookBlock): the usage limit and the loop's pace. A loop
 * that waits for the plan's own reset is held by a limit too, and of two limits the later end counts. `endless` is a limit
 * whose end is not known. `free` is when both are over: 0 when nothing holds, Infinity when `endless`.
 */
function heldNow(ctx: Pick<EngineContext, 'db' | 'now'>, holds: ProviderHold[], loopId: string, work: WorkProvider) {
  const used = providerHold(holds, work);
  const paced = paceHold(ctx, loopId, work);
  const reset = paced?.phase.cause?.code === 'waiting_limit' ? paced : undefined;
  const endless = !!used && used.phase.cause?.params?.until === undefined;
  const limit = reset && (!used || (!endless && reset.until > used.until)) ? reset : used;
  return { limit, paced, pace: reset ? undefined : paced, endless, free: endless ? Infinity : Math.max(limit?.until ?? 0, paced?.until ?? 0) };
}
type Held = ReturnType<typeof heldNow>;

/** Does the pace of the loop hold this person beyond `until`? */
const pacedBeyond = (h: Held, until: number): boolean => h.pace !== undefined && h.pace.until > until;

/** The usage limit that holds a person, with its end when that is known, and the pace that goes on holding them after it. */
function limitReason(h: Held & { limit: NonNullable<Held['limit']> }, now: number, notDue?: true) {
  const { provider, until } = h.limit.phase.cause!.params ?? {};
  const known = until !== undefined;
  const pace = known && pacedBeyond(h, h.limit.until) ? h.pace!.phase.cause?.params?.next : undefined;
  return words('loop_check_limit', { provider, until: known ? localTime(h.limit.until, now) : undefined, pace, notDue });
}

/**
 * Why, of the people who wait for a retry, the one who may try first waits after a look without an answer, and until
 * when. The provider named is the one whose limit ended that look, also when its hold is over by now or the person has moved
 * to another. The time counts the limit that holds the person today (heldNow) when a limit ended that look, and also when the
 * loop's pace holds them beyond the wait, so that the pace is named only when it is the longest; `pace` says that it is.
 * While a counted limit is on whose end is not known, no time is named. Reads only.
 */
function retryParams(ctx: Pick<EngineContext, 'db' | 'now'>, r: ViewRow, waiting: { id: string }[], now: number) {
  const { db } = ctx;
  const holds = providerHolds(db, r.machine_id ?? '', now);
  const tries = waiting.flatMap(({ id }) => {
    const next = nextTry(db, r.project_id, id);
    if (!next) return [];
    const held = heldNow(ctx, holds, r.id, personProvider(db, id));
    const counted = next.limited !== undefined || (held.paced?.until ?? 0) > next.at;
    const own = Math.max(next.at, (counted && held.limit?.until) || 0);
    return [{
      cause: next.limited ? 'limit' : 'machine', provider: next.limited && limitedJobHold(db, next.limited).phase.cause?.params?.provider,
      at: Math.max(own, held.pace?.until ?? 0), own, held, endless: counted && held.endless,
    }];
  });
  const first = tries.sort((a, b) => a.at - b.at)[0];
  if (!first) return undefined;
  const { cause, provider, at, own, held, endless } = first;
  if (endless) return { cause, provider };
  if (pacedBeyond(held, own)) return { cause, provider, pace: true, until: held.pace!.phase.cause?.params?.next };
  return { cause, provider, until: localTime(at, now) };
}

/**
 * Until when no look of the loop can start, and why: only when everybody in it who can look is held now with a known end.
 * The time is the first at which one of them is free of both holds, with the hold that ends then. Reads only.
 */
function heldParams(
  ctx: Pick<EngineContext, 'db' | 'now'>, r: ViewRow, holds: ProviderHold[], now: number,
): { held?: 'limit' | 'pace'; provider?: string | number | boolean; until?: string } {
  const people = lookersOf(ctx.db, r.project_id, r.id).map((p) => heldNow(ctx, holds, r.id, personProvider(ctx.db, p.id)));
  if (people.some((h) => h.endless || !h.free)) return {};
  const first = people.sort((a, b) => a.free - b.free)[0];
  if (!first) return {};
  if (pacedBeyond(first, first.limit?.until ?? 0)) {
    // A pace with no time to name (a share of nothing) has no known end.
    const until = first.pace!.phase.cause?.params?.next;
    return until === undefined ? {} : { held: 'pace', until: String(until) };
  }
  return { held: 'limit', provider: first.limit!.phase.cause?.params?.provider, until: localTime(first.limit!.until, now) };
}

/**
 * What a checking loop with nobody due says about its next look: the time, or what has to happen first, and that the last
 * look of that person brought no answer. A limit on their provider or the pace of the loop delays the time, as the claim
 * would (lookBlock): when the pace lasts longer than their own time, the pace is named, or the limit while one is on too.
 * A look with no time of its own says until when none can start (heldParams). A limit whose end is not known allows neither
 * a time nor a moment; it is named when it holds everyone who can look and the last look did not fail by itself. Reads only.
 */
function nextReason(ctx: Pick<EngineContext, 'db' | 'now'>, r: ViewRow, now: number) {
  const { db } = ctx;
  const holds = providerHolds(db, r.machine_id!, now);
  const blocks = (id: string) => heldNow(ctx, holds, r.id, personProvider(db, id));
  const look = nextLook(db, r.project_id, r.id, now, (id) => blocks(id).free);
  if (!look) return words('loop_check_waiting');
  const failed = !!nextTry(db, r.project_id, look.id);
  const held = blocks(look.id);
  const { limit, paced, pace, endless } = held;
  if (endless && !failed && lookersOf(db, r.project_id, r.id).every((p) => blocks(p.id).endless)) return limitReason({ ...held, limit: limit! }, now, true);
  // Their own time, with nothing holding them: everybody else counts as held for ever, so that nextLook answers for them.
  const own = nextLook(db, r.project_id, r.id, now, (id) => (id === look.id ? 0 : Infinity))!.at;
  // A pace that lasts longer than that is a wait of its own, and a limit that is on goes before it, however long it lasts.
  if (!endless && paced && own !== undefined && paced.until > own) {
    if (limit) return limitReason({ ...held, limit }, now, true);
    return words('loop_check_pace', { next: pace!.phase.cause?.params?.next, notDue: true });
  }
  const when = look.at === Infinity ? {} : { wakes: look.wakes, n: look.n, next: look.at === undefined ? undefined : localTime(look.at, now) };
  const stopped = look.at === undefined ? heldParams(ctx, r, holds, now) : {};
  if (!failed) return words('loop_check_waiting', { ...when, ...stopped });
  const { cause, provider } = retryParams(ctx, r, [look], now)!;
  // After a limit, `provider` names the one that ended the look. The limit on now can be another one: the person was moved.
  const named = cause !== 'limit' ? {} : { provider, ...(stopped.held === 'limit' && stopped.provider !== provider && { heldProvider: stopped.provider ?? '' }) };
  return words('loop_check_missed', { cause, ...when, ...stopped, ...named });
}

/**
 * What a running checking loop says about itself: why nobody has looked yet, asked as takeLook asks it
 * (server/engine/claim.ts). A wait is named only when none of the due people could start. A loop that looks when asked
 * says first whether an ask is open; one that looks by itself, whether its look is open. Without a machine nobody can
 * look, whoever is due. Reads only.
 */
function checkReason(ctx: Pick<EngineContext, 'db' | 'now'>, r: ViewRow) {
  const { db } = ctx;
  if (!lookersOf(db, r.project_id, r.id).length) return words('loop_check_nobody');
  const onAsk = looksOnAsk(r);
  const asked = askOpen(db, r);
  if (onAsk && !asked.length) return words('loop_check_on_ask');
  if (asked.some((p) => p.looking)) return words('loop_check_looking');
  if (!onAsk && lookOpen(db, r.project_id, r.id)) return words('loop_check_looking', { own: true });
  if (r.machine_id === null) return words('loop_check_no_machine');
  const now = ctx.now();
  const due = dueLookers(db, r.project_id, now).filter((p) => p.check.loop === r.id);
  const free = words(onAsk ? 'loop_check_asked' : 'loop_check_waiting');
  if (!due.length) {
    // Asked and not due: the last look brought no answer, and the wait after it has not passed.
    if (onAsk) return words('loop_check_ask_retry', retryParams(ctx, r, asked, now));
    const waiting = retryLookers(db, r.project_id, r.id, now);
    return waiting.length ? words('loop_check_retry', retryParams(ctx, r, waiting, now)) : nextReason(ctx, r, now);
  }
  if (openLookJobs(db, r.project_id) > 0) return words('loop_check_open');

  const machine = { id: r.machine_id, engineer_slots: r.engineer_slots! };
  const holds = providerHolds(db, machine.id, now);
  const held = heldReviews(ctx, machine.id, holds);
  const blocks = due.map((p) => lookBlock(ctx, r.project_id, r.id, p, machine, holds, held));
  if (blocks.some((b) => !b.hold && !b.full)) return free;

  // When the one of them who may start first waits for a limit, theirs is named, and the pace that outlasts it.
  const first = due.map((p) => heldNow(ctx, holds, r.id, providerOfWork(db, p.id, p.role.provider_kind))).sort((a, b) => a.free - b.free)[0]!;
  if (first.limit) return limitReason({ ...first, limit: first.limit }, now);
  const waits = blocks.flatMap((b) => (b.hold ? [b.hold] : [])).sort((a, b) => a.until - b.until);
  const limit = waits.find((h) => h.phase.cause?.code === 'waiting_limit');
  if (limit) {
    const { provider, until } = limit.phase.cause!.params ?? {};
    // A limit whose reset the provider did not give names no time.
    return words('loop_check_limit', { provider, until: until === undefined ? undefined : localTime(limit.until, now) });
  }
  if (waits.length) return words('loop_check_pace', { next: waits[0]!.phase.cause?.params?.next });
  return words('loop_check_full');
}

function entry(ctx: Pick<EngineContext, 'db' | 'now'>, r: ViewRow): ProjectLoopEntry {
  const { reason, atWork } = currentReason(ctx, r, r.project_id, r.state);
  return {
    id: r.id, project_id: r.project_id, name: r.name, job: r.job, wakes: r.wakes, wakes_arg: r.wakes_arg, state: r.state,
    limits: { goal: r.goal, week_share: r.week_share, engineers_max: r.engineers_max, reserve_pct: r.reserve_pct },
    people: peopleOf(ctx.db, r.project_id, r.id).map((p) => ({ id: p.id, name: p.name, template: p.template, count: p.count, working: p.working === 1 })),
    asked: askOpen(ctx.db, r).length > 0,
    reason: atWork && r.job === 'check' ? checkReason(ctx, r) : reason,
  };
}

const limit = bodyLimit({ maxSize: BODY_MAX, onError: () => { throw refusal(413, 'loop_body_too_big'); } });

export function projectLoopRoutes(app: Hono<Env>, ctx: Pick<EngineContext, 'db' | 'publish' | 'now'>): void {
  const { db } = ctx;
  const by = (c: Context<Env>) => ({ actor: c.get('actor'), via: c.get('via') });
  const view = (id: string) => entry(ctx, db.prepare(`${SELECT} WHERE l.id=?`).get(id) as unknown as ViewRow);
  /** Tells the screens and names the undo line, when something changed. */
  const told = (c: Context<Env>, changeId: string | null) => {
    if (!changeId) return;
    ctx.publish({ topic: 'loops' });
    c.header('X-Change-Id', changeId);
  };

  app.get('/api/projects/:project/loops', (c) => {
    const project = projectOf(db, c.req.param('project'));
    const rows = db.prepare(`${SELECT} WHERE l.project_id=? ORDER BY l.id=l.project_id DESC, l.sort, l.rowid`).all(project) as unknown as ViewRow[];
    const loops = rows.map((r) => ({ team: r.of_team, loop: entry(ctx, r) })).filter((r) => !r.team || r.loop.people.length).map((r) => r.loop);
    return c.json({ loops } satisfies ProjectLoopsAnswer);
  });

  app.post('/api/projects/:project/loops', limit, async (c) => {
    const body = await jsonObject(c);
    const id = randomUUID();
    const changeId = transaction(db, () => {
      const project = projectOf(db, c.req.param('project')!);
      const start = defaultsOf('loop') as unknown as Values;
      const { values, people } = checked(body, {
        name: '', job: null, wakes: 'always', wakes_arg: null,
        goal: start.goal, week_share: start.week_share, engineers_max: start.engineers_max, reserve_pct: RESERVE_DEFAULT,
      }, false);
      insertLoop(db, id, project, values, words('loop_stopped_ready'));
      const members = (people ?? []).map((m) => addLoopPerson(db, project, id, m.template, m.count));
      refuseIdleLookers(db, project, id, values.job);
      const none: Team = Object.fromEntries(members.map((m) => [m, null]));
      return record(db, {
        ...by(c), table: UNDO_TABLE, rowId: id,
        before: { whole: true, loop: null, team: none } satisfies Snapshot,
        after: { whole: true, loop: rowOf(db, id), team: readTeam(db, members) } satisfies Snapshot,
      });
    });
    told(c, changeId);
    return c.json(view(id), 201);
  });

  app.patch('/api/project-loops/:id', limit, async (c) => {
    const id = c.req.param('id')!;
    const body = await jsonObject(c);
    const changeId = transaction(db, () => {
      const loop = find(db, id);
      const { values, people } = checked(body, loop, loop.id === loop.project_id);
      if (values.job !== loop.job && busy(loop.state)) throw refusal(409, 'loop_job_running');
      // A moment that changes to or from 'when you ask' leaves no ask behind: neither the one the loop had, nor one that an
      // Undo left stored under another moment. The line then holds the ask too, so that Undo brings it back.
      const drop = looksOnAsk(loop) !== looksOnAsk(values) && ASK.some((k) => loop[k] !== null);
      const columns: readonly string[] = drop ? [...EDITABLE, ...ASK] : EDITABLE;
      const before = pick({ ...loop }, columns);
      db.prepare(`UPDATE loops SET ${EDITABLE.map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...EDITABLE.map((k) => values[k]), id);
      if (drop) db.prepare('UPDATE loops SET asked_at=NULL, asked_people=NULL WHERE id=?').run(id);
      const after = pick(rowOf(db, id)!, columns);
      const team = people ? setTeam(db, loop.project_id, id, people) : { before: {}, after: {} };
      if (people || values.job !== loop.job) refuseIdleLookers(db, loop.project_id, id, values.job);
      // Sending what is already stored changes nothing, so it leaves no line to undo.
      if (JSON.stringify(before) === JSON.stringify(after) && !Object.keys(team.after).length) return null;
      return record(db, {
        ...by(c), table: UNDO_TABLE, rowId: id,
        before: { loop: before, team: team.before } satisfies Snapshot,
        after: { loop: after, team: team.after } satisfies Snapshot,
      });
    });
    told(c, changeId);
    return c.json(view(id));
  });

  function move(c: Context<Env>, ask: 'running' | 'stopped') {
    const id = c.req.param('id')!;
    told(c, transaction(db, () => moveLoop(db, ctx.now(), id, ask, by(c))));
    return c.json(view(id));
  }
  app.post('/api/project-loops/:id/start', (c) => move(c, 'running'));
  app.post('/api/project-loops/:id/stop', (c) => move(c, 'stopped'));

  app.post('/api/project-loops/:id/ask', (c) => {
    const id = c.req.param('id');
    const changeId = transaction(db, () => {
      const loop = find(db, id);
      if (!looksOnAsk(loop)) throw refusal(409, 'loop_ask_moment');
      if (loop.state !== 'running') throw refusal(409, 'loop_ask_paused');
      if (!lookersOf(db, loop.project_id, id).length) throw refusal(409, 'loop_ask_nobody');
      // Somebody still has to look for the last ask, so asking again adds nothing.
      if (askOpen(db, loop).length) return null;
      // The ask covers who works here now; somebody who joins or is switched on later waits for the next one.
      const working = db.prepare('SELECT id FROM people WHERE project_id=? AND loop_id=? AND working=1 ORDER BY sort, rowid')
        .all(loop.project_id, id) as { id: string }[];
      db.prepare('UPDATE loops SET asked_at=?, asked_people=? WHERE id=?').run(ctx.now(), JSON.stringify(working.map((p) => p.id)), id);
      return record(db, {
        ...by(c), table: UNDO_TABLE, rowId: id,
        before: { loop: pick({ ...loop }, ASK), team: {} } satisfies Snapshot,
        after: { loop: pick(rowOf(db, id)!, ASK), team: {} } satisfies Snapshot,
      });
    });
    told(c, changeId);
    return c.json(view(id));
  });

  app.delete('/api/project-loops/:id', (c) => {
    const id = c.req.param('id');
    const changeId = transaction(db, () => {
      const loop = find(db, id);
      if (loop.id === loop.project_id) throw refusal(409, 'loop_remove_build');
      if (busy(loop.state)) throw refusal(409, 'loop_remove_running');
      return record(db, { ...by(c), table: UNDO_TABLE, rowId: id, ...remove(db, loop) });
    });
    told(c, changeId);
    return c.json({ ok: true });
  });
}
