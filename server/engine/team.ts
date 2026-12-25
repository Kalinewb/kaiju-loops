// The people of a preset (docs/UX.md, "Presets carry the complexity"): a project gets its team when its setup is
// finished, and choosing another preset afterwards changes the team (`swapTeam`). Nobody is deleted: a job the new preset
// does not have rests. `addPersonFromTemplate` is the one function that adds a person from a ready-made job.
//
// Somebody who only looks around (an auditor, a tester, a designer) works in a checking loop, never in a loop that builds
// (docs/PRODUCT.md, "Projects and loops": people have no schedule of their own). The team's own checking loops are marked
// `of_team`: they belong to the team a preset gives, beside the Build loop. `intoCheckLoops` and `placePerson` put people
// there; migration 14 did the same, once, for the people of older data.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { standingLines } from '../changes.ts';
import type { LoopJob } from '../../shared/loop-work.ts';
import type { LoopWakes } from '../../shared/loops.ts';
import { BUILTIN_PRESETS, PERSON_TEMPLATES, personFromTemplate } from '../../shared/presets.ts';
import { defaultsOf, TEAM_MAX, type TeamMember } from '../../shared/setup-schema.ts';
import { words } from '../../shared/words.ts';
import { PM_TEMPLATES } from './roles/split.ts';

/** The preset a loop without a chosen team starts from. */
export const DEFAULT_PRESET_ID = 'product-team';

/** The stored column values of one person (everything but id, project and sort). */
export interface PersonRow {
  template: string; name: string; job_line: string; instructions: string; may: string; runs: string; runs_arg: number | null;
  working: number; model_tier: string; provider_id: string | null; model_id: string | null; effort: string; spend_share: number; count: number;
}

/**
 * The provider a person gets when none is chosen: the oldest real provider that a machine reports as working, or null
 * while there is none (the machine's hello then gives it to everybody still without one, see machines.ts).
 */
export function workingProvider(db: DatabaseSync): string | null {
  const row = db.prepare(`SELECT v.id FROM providers v WHERE v.id NOT LIKE 'sample-%'
    AND EXISTS (SELECT 1 FROM machine_providers m WHERE m.provider_id = v.id AND m.ok = 1) ORDER BY v.created_at, v.id LIMIT 1`).get() as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * The one insert of a person: takes the next `sort` of the project's people (largest plus one), makes the id, stores the
 * row and returns the id. The people route and a preset's people both add through it.
 */
export function insertPerson(db: DatabaseSync, projectId: string, row: PersonRow): string {
  const id = randomUUID();
  // A person made without a provider gets the one that works, so a new team can work at once (it used to fail every job
  // with "No provider is set" until each person was given one by hand).
  row = { ...row, provider_id: row.provider_id ?? workingProvider(db) };
  const { n } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS n FROM people WHERE project_id=?').get(projectId) as { n: number };
  db.prepare(`INSERT INTO people (id, project_id, sort, template, job_line, instructions, name, count, may, runs, runs_arg, working,
      model_tier, provider_id, model_id, effort, spend_share) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, projectId, n, row.template, row.job_line, row.instructions, row.name, row.count, row.may, row.runs, row.runs_arg, row.working,
      row.model_tier, row.provider_id, row.model_id, row.effort, row.spend_share);
  return id;
}

/**
 * Adds one person made from a template, at the end of the project's people, through `insertPerson`. It stores the
 * template's values and the `count` a preset sets. The "Add a person" route does not do this: it stores what it is sent
 * (the form fills the template's values itself before posting). Returns the new person's id, or null when the template
 * is not known.
 */
export function addPersonFromTemplate(db: DatabaseSync, projectId: string, template: string, count = 1): string | null {
  if (!PERSON_TEMPLATES[template]) return null;
  const { sort: _sort, ...row } = personValues(template, count, 0);
  return insertPerson(db, projectId, row);
}

/** A job's people, made from the template, in this loop. Returns the new person's id. The template must be a known one. */
export function addLoopPerson(db: DatabaseSync, projectId: string, loopId: string, template: string, count: number): string {
  const id = addPersonFromTemplate(db, projectId, template, count)!;
  db.prepare('UPDATE people SET loop_id=? WHERE id=?').run(loopId, id);
  return id;
}

/** What a new loop is stored with, besides its id, its project and its place in the list. */
export interface NewLoop {
  name: string; job: LoopJob; wakes: LoopWakes; wakes_arg: number | null;
  goal: string; week_share: number; engineers_max: number; reserve_pct: number;
}

/**
 * The one insert of an added loop: stopped, with the reason it gives until it is started, last in the project's list.
 * Adding a loop and a new project's "Look after" both go through it.
 */
export function insertLoop(db: DatabaseSync, id: string, projectId: string, values: NewLoop, reason: ReturnType<typeof words>): void {
  const { sort } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS sort FROM loops WHERE project_id=?').get(projectId) as { sort: number };
  db.prepare(`INSERT INTO loops (id, project_id, sort, state, state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by,
      name, job, wakes, wakes_arg, goal, week_share, engineers_max, reserve_pct) VALUES (?,?,?,'stopped',?,?,?,'template',?,?,?,?,?,?,?,?)`)
    .run(id, projectId, sort, reason.code, reason.tech, reason.plain, values.name, values.job, values.wakes, values.wakes_arg,
      values.goal, values.week_share, values.engineers_max, values.reserve_pct);
}

/** What "Look after" is made with. Its goal and share of the week come from the Build loop. */
const LOOK_AFTER = { name: 'Look after', job: 'maintain', wakes: 'always', wakes_arg: null, engineers_max: 1, reserve_pct: 20 } as const;

/** The one working person a new project's "Look after" loop has. The reviewer, the lead and the product manager are the project's own. */
const MAINTAINER = { template: 'engineer', name: 'Maintainer' } as const;

/**
 * Gives a project its second loop, "Look after", which waits for the first release (docs/PRODUCT.md, "Projects and
 * loops"), with the Build loop's goal and share of the week. A Maintained project is released already, so there it is just
 * ready to start. Nothing is made when the project has a loop that maintains, or no Build loop. Call once, when the setup
 * of a project that had no team is finished.
 */
export function addLookAfterLoop(db: DatabaseSync, projectId: string): void {
  if (db.prepare("SELECT 1 FROM loops WHERE project_id=? AND job='maintain'").get(projectId)) return;
  const build = db.prepare('SELECT l.goal, l.week_share, p.stage FROM loops l JOIN projects p ON p.id=l.project_id WHERE l.id=?')
    .get(projectId) as { goal: string; week_share: number; stage: string } | undefined;
  if (!build) return;
  const id = randomUUID();
  insertLoop(db, id, projectId, {
    ...LOOK_AFTER, goal: build.goal, week_share: build.week_share,
  }, words(build.stage === 'maintained' ? 'loop_stopped_ready' : 'loop_waits_release'));
  const person = addLoopPerson(db, projectId, id, MAINTAINER.template, 1);
  db.prepare('UPDATE people SET name=? WHERE id=?').run(MAINTAINER.name, person);
}

/**
 * What a person made from a template is stored as. Every value that comes from the template is read through
 * `personFromTemplate` (the same one the "Add a person" form uses); only what a preset's person has on top is added here.
 */
function personValues(template: string, count: number, sort: number): PersonRow & { sort: number } {
  const t = personFromTemplate(template);
  return {
    template, sort, count, working: 1, provider_id: null, model_id: null,
    name: t.name as string, job_line: t.job_line as string, instructions: t.instructions as string, may: t.may as string,
    runs: t.runs as string, runs_arg: typeof t.runs_arg === 'number' ? t.runs_arg : null,
    model_tier: t.model_tier as string, effort: t.effort as string, spend_share: t.spend_share as number,
  };
}

/**
 * The one reader of a preset's people: the known jobs with a whole count of 1 or more, in the list's order. It takes the
 * stored text or a list; anything that cannot be read is no people. The preset's card, choosing another preset and a
 * project's first team all read through it, so the card shows exactly the people the change gives.
 */
export function knownPeople(stored: unknown): TeamMember[] {
  try {
    const list: unknown = typeof stored === 'string' ? JSON.parse(stored) : stored;
    return Array.isArray(list)
      ? (list as (TeamMember | null)[]).filter((m): m is TeamMember => !!m && Object.hasOwn(PERSON_TEMPLATES, m.template) && Number.isInteger(m.count) && m.count >= 1)
      : [];
  } catch { return []; }
}

/** The people of a preset: the stored row (the owner may have changed it), else the built-in one. None for no preset. */
function membersOf(db: DatabaseSync, presetId: string | null): TeamMember[] {
  if (presetId === null) return [];
  const row = db.prepare('SELECT people FROM presets WHERE id=?').get(presetId) as { people: string } | undefined;
  return knownPeople(row ? row.people : BUILTIN_PRESETS.find((p) => p.id === presetId)?.people);
}

/** How many of each job a preset has, in the preset's order. */
function countsOf(members: TeamMember[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of members) counts.set(m.template, (counts.get(m.template) ?? 0) + m.count);
  return counts;
}

/** These jobs have their own way to get work, so no checking loop takes them. */
export const OWN_WAY: readonly string[] = ['engineer', 'reviewer', 'lead', ...PM_TEMPLATES];

/** Does this person only look around: may read or add tasks, and has no other way to get work? */
export const looksAround = (p: { may: string; template: string }): boolean => (p.may === 'read' || p.may === 'tasks') && !OWN_WAY.includes(p.template);

/** The checking loop that a person's stored rule (`runs`, `runs_arg`) asks for: when it wakes, and what it is called. */
export function checkRuleOf(runs: string, runsArg: number | null): { wakes: string; wakes_arg: number | null; name: string } {
  const n = (usual: number) => (runsArg !== null && runsArg >= 1 ? runsArg : usual);
  switch (runs) {
    case 'every_change': return { wakes: runs, wakes_arg: null, name: 'Checks on every change' };
    case 'every_n_merges': return { wakes: runs, wakes_arg: n(5), name: n(5) === 1 ? 'Checks after every merge' : `Checks every ${n(5)} merges` };
    case 'every_minutes': return { wakes: runs, wakes_arg: n(10), name: n(10) === 1 ? 'Checks every minute' : `Checks every ${n(10)} minutes` };
    case 'daily': return { wakes: runs, wakes_arg: null, name: 'Daily checks' };
    case 'queue_low': return { wakes: runs, wakes_arg: null, name: 'Checks when work runs low' };
    case 'ideas_low': return { wakes: runs, wakes_arg: null, name: 'Checks when ideas run low' };
    // 'always' too: such a person was never woken by themselves.
    default: return { wakes: 'on_ask', wakes_arg: null, name: 'Checks when you ask' };
  }
}

/** What a team's checking loop takes from the Build loop when it is made. */
const TAKEN = ['state', 'goal', 'week_share', 'started_at', 'state_reason_code', 'state_reason_tech', 'state_reason_plain', 'state_reason_plain_by'] as const;
type BuildLoop = Record<(typeof TAKEN)[number], string | number | null>;

/**
 * The one rule for which loops are shown to the owner, as an SQL condition on a `loops` row named `l`: every loop but a
 * team's checking loop with nobody in it. Resting people count as somebody.
 */
export const SHOWN_LOOP = '(l.of_team=0 OR EXISTS (SELECT 1 FROM people sl WHERE sl.loop_id=l.id))';

/**
 * The id of the team's checking loop with this rule, made when there is none. A loop that is made, or that was left with
 * nobody, takes the Build loop's state, goal, share of the week and start time. A check has nothing to finish, so a
 * stopping Build loop gives a stopped one.
 */
function teamLoop(db: DatabaseSync, projectId: string, build: BuildLoop, rule: ReturnType<typeof checkRuleOf>): string {
  const found = db.prepare(`SELECT l.id, ${SHOWN_LOOP} AS used FROM loops l
    WHERE l.project_id=? AND l.of_team=1 AND l.job='check' AND l.wakes=? AND l.wakes_arg IS ? ORDER BY l.sort, l.id LIMIT 1`)
    .get(projectId, rule.wakes, rule.wakes_arg) as { id: string; used: number } | undefined;
  if (found?.used) return found.id;
  const from: BuildLoop = { ...build };
  if (from.state === 'stopping') {
    from.state = 'stopped';
    if (from.state_reason_code !== 'loop_finished') {
      const w = words('loop_stopped_owner');
      Object.assign(from, { state_reason_code: w.code, state_reason_tech: w.tech, state_reason_plain: w.plain, state_reason_plain_by: 'template' });
    }
  }
  const values = TAKEN.map((c) => from[c]);
  if (found) {
    db.prepare(`UPDATE loops SET ${TAKEN.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...values, found.id);
    return found.id;
  }
  const id = randomUUID();
  const { sort } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS sort FROM loops WHERE project_id=?').get(projectId) as { sort: number };
  db.prepare(`INSERT INTO loops (id, project_id, name, job, wakes, wakes_arg, of_team, sort, ${TAKEN.join(', ')})
    VALUES (?,?,?,'check',?,?,1,?,${TAKEN.map(() => '?').join(',')})`)
    .run(id, projectId, rule.name, rule.wakes, rule.wakes_arg, sort, ...values);
  return id;
}

/** How a person gets work, as stored with them. */
export type StoredRule = Pick<PersonRow, 'runs' | 'runs_arg'>;

/** Do both ask for the same checking loop? */
const sameRule = (a: StoredRule, b: StoredRule): boolean => {
  const x = checkRuleOf(a.runs, a.runs_arg), y = checkRuleOf(b.runs, b.runs_arg);
  return x.wakes === y.wakes && x.wakes_arg === y.wakes_arg;
};

/**
 * Puts one person in the loop their work belongs to. Somebody who only looks around and is in no checking loop joins the
 * team's checking loop for their stored rule. Somebody in a team's checking loop goes back to the Build loop when they no
 * longer only look around, and to the team's loop for the new rule when the change being made gave them another one:
 * `before` is what was stored ahead of that change. Everyone else stays, so a loop whose rule the owner changed keeps its
 * people, and so does everyone in a project without a Build loop. True when they moved.
 */
export function placePerson(db: DatabaseSync, personId: string, before?: StoredRule | null): boolean {
  const p = db.prepare(`SELECT p.project_id, p.template, p.may, p.runs, p.runs_arg, coalesce(p.loop_id, p.project_id) AS loop, l.job, l.of_team
    FROM people p LEFT JOIN loops l ON l.id = coalesce(p.loop_id, p.project_id) WHERE p.id=?`).get(personId) as
    (StoredRule & { project_id: string; template: string; may: string; loop: string; job: string | null; of_team: number | null }) | undefined;
  if (!p) return false;
  const build = db.prepare(`SELECT ${TAKEN.join(', ')} FROM loops WHERE id=?`).get(p.project_id) as BuildLoop | undefined;
  if (!build) return false;
  let loopId: string;
  if (!looksAround(p)) {
    if (p.of_team !== 1) return false;
    loopId = p.project_id;
  } else {
    if (p.job === 'check' && !(p.of_team === 1 && before && !sameRule(before, p))) return false;
    loopId = teamLoop(db, p.project_id, build, checkRuleOf(p.runs, p.runs_arg));
    if (loopId === p.loop) return false;
  }
  db.prepare('UPDATE people SET loop_id=? WHERE id=?').run(loopId, personId);
  return true;
}

/** `placePerson` for everyone of a project, in the team's order. */
export function intoCheckLoops(db: DatabaseSync, projectId: string): void {
  const people = db.prepare('SELECT id FROM people WHERE project_id=? ORDER BY sort, rowid').all(projectId) as { id: string }[];
  for (const p of people) placePerson(db, p.id);
}

/**
 * The SQL condition for the people of a project's team (`?1` is the project's id): those of the Build loop (with no loop or
 * with its id) and of the team's checking loops. A preset is this team, so the people of the project's other loops are
 * never read or changed here.
 */
export const OF_TEAM = 'project_id=?1 AND (coalesce(loop_id, project_id)=?1 OR loop_id IN (SELECT id FROM loops WHERE project_id=?1 AND of_team=1))';

const engineersWorking = (db: DatabaseSync, projectId: string): number =>
  (db.prepare(`SELECT coalesce(sum(count), 0) AS n FROM people WHERE ${OF_TEAM} AND template='engineer' AND working=1`).get(projectId) as { n: number }).n;

/** A person an earlier change of preset put to rest: the count they rested with, and the preset that was left then. */
export interface Rested { count: number; presetId: string | null }

/**
 * Changes a finished project's team from one preset's to another's. A job of the new preset that nobody has is added; one
 * that somebody has is kept with everything the owner changed. When none of them works, the first works again. A single
 * person gets the new preset's count when the owner never changed theirs: their count is still the one of the preset being
 * left or, when that preset does not have the job and they rest, the one they were put to rest with and that the preset
 * left then gave (`rested`, by person id, which the caller reads from the undo log). A job only the old preset has rests.
 * Everybody else is left alone. A project still being set up, and a preset without people, change nobody.
 *
 * With `followTeam`, the loop's "Engineers at most" moves with the team when the new team has engineers. When engineers
 * worked before, it moves only if it was their number; any other number is the owner's and is kept. When none worked
 * before, it is raised to the number now working and never lowered.
 */
export function swapTeam(db: DatabaseSync, projectId: string, fromPresetId: string | null, toPresetId: string | null, followTeam: boolean,
  rested: ReadonlyMap<string, Rested> = new Map()): void {
  if (!db.prepare("SELECT 1 FROM projects WHERE id=? AND setup_state='ready'").get(projectId)) return;
  const members = membersOf(db, toPresetId);
  if (!members.length) return;
  const was = countsOf(membersOf(db, fromPresetId));
  const will = countsOf(members);
  const engineersBefore = engineersWorking(db, projectId);
  const people = db.prepare(`SELECT id, template, working, count FROM people WHERE ${OF_TEAM} ORDER BY sort, rowid`)
    .all(projectId) as { id: string; template: string; working: number; count: number }[];
  const countUntouched = (p: (typeof people)[number]): boolean => {
    if (was.has(p.template)) return p.count === was.get(p.template);
    const r = rested.get(p.id);
    return p.working === 0 && !!r && p.count === r.count && p.count === countsOf(membersOf(db, r.presetId)).get(p.template);
  };

  for (const [template, count] of will) {
    const have = people.filter((p) => p.template === template);
    if (!have.length) {
      for (const m of members) if (m.template === template) addPersonFromTemplate(db, projectId, template, m.count);
      continue;
    }
    if (!have.some((p) => p.working === 1)) db.prepare('UPDATE people SET working=1 WHERE id=?').run(have[0].id);
    if (have.length === 1 && countUntouched(have[0])) db.prepare('UPDATE people SET count=? WHERE id=?').run(count, have[0].id);
  }
  for (const p of people) if (was.has(p.template) && !will.has(p.template)) db.prepare('UPDATE people SET working=0 WHERE id=?').run(p.id);
  intoCheckLoops(db, projectId);

  const engineers = engineersWorking(db, projectId);
  if (!followTeam || engineers === 0) return;
  if (engineersBefore === 0) {
    db.prepare('UPDATE loops SET engineers_max=min(max(engineers_max, ?), ?) WHERE id=?').run(engineers, TEAM_MAX, projectId);
  } else {
    db.prepare('UPDATE loops SET engineers_max=? WHERE id=? AND engineers_max=?')
      .run(Math.min(engineers, TEAM_MAX), projectId, Math.min(engineersBefore, TEAM_MAX));
  }
}

/** Adds the people of a preset to a project, in the preset's order. Returns how many rows were added. */
export function addPeopleOfPreset(db: DatabaseSync, projectId: string, presetId: string): number {
  let added = 0;
  for (const m of membersOf(db, presetId)) if (addPersonFromTemplate(db, projectId, m.template, m.count)) added++;
  return added;
}

/**
 * Gives a project its team when it has none: the Build loop's preset, or the built-in "Product team" (whose id is then stored
 * on the loop). The loop then lets all of the team's engineers work, and those who only look around are in the team's
 * checking loops. A project that already has a team gets nobody added and keeps its number. True when it had none.
 */
export function giveTeamIfNone(db: DatabaseSync, projectId: string): boolean {
  if (db.prepare(`SELECT 1 FROM people WHERE ${OF_TEAM}`).get(projectId)) return false;
  const loop = db.prepare('SELECT preset_id FROM loops WHERE id=?').get(projectId) as { preset_id: string | null } | undefined;
  let presetId = loop?.preset_id ?? null;
  if (presetId === null) {
    presetId = DEFAULT_PRESET_ID;
    // The id needs its row; a database that was not seeded gets the built-in team first.
    const p = BUILTIN_PRESETS.find((b) => b.id === presetId)!;
    db.prepare("INSERT OR IGNORE INTO presets (id, name, line, people, defaults, builtin) VALUES (?, ?, ?, ?, '{}', 1)")
      .run(p.id, p.name, p.line, JSON.stringify(p.people));
    db.prepare('UPDATE loops SET preset_id=? WHERE id=?').run(presetId, projectId);
  }
  addPeopleOfPreset(db, projectId, presetId);
  intoCheckLoops(db, projectId);
  letEveryEngineerWork(db, projectId);
  return true;
}

/**
 * Lets as many engineers work as the new team has. A number other than the loop form's default is the owner's choice and
 * is kept; so is the number for a team without engineers, because triage and lead work use the same limit.
 */
function letEveryEngineerWork(db: DatabaseSync, projectId: string): void {
  const { n } = db.prepare(`SELECT coalesce(sum(count), 0) AS n FROM people WHERE ${OF_TEAM} AND template='engineer'`).get(projectId) as { n: number };
  if (n === 0) return;
  db.prepare('UPDATE loops SET engineers_max=? WHERE id=? AND engineers_max=?')
    .run(Math.min(n, TEAM_MAX), projectId, defaultsOf('loop').engineers_max as number);
}

/**
 * True when the project's people are exactly the ones finishing its setup gives, none changed, added or removed: the team
 * of its loop's preset and, outside that team, at most the "Look after" loop's own person. Such people can be made again
 * by finishing the setup, so taking back the start of the project may remove them; any other team is the owner's work and
 * is kept.
 */
export function teamIsUntouched(db: DatabaseSync, projectId: string): boolean {
  const loop = db.prepare('SELECT preset_id FROM loops WHERE id=?').get(projectId) as { preset_id: string | null } | undefined;
  if (!loop?.preset_id) return false;
  const select = `SELECT template, sort, name, job_line, instructions, count, may, runs, runs_arg, working, model_tier, provider_id,
      model_id, effort, spend_share FROM people WHERE`;
  // The provider insertPerson gives by itself (workingProvider) is not the owner's choice, so it counts as none.
  const auto = workingProvider(db);
  const own = (row: object) => (auto !== null && (row as { provider_id?: unknown }).provider_id === auto ? { ...row, provider_id: null } : row);
  const same = (row: object, want: object) => JSON.stringify(Object.entries(own(row)).sort()) === JSON.stringify(Object.entries(want).sort());
  const want = membersOf(db, loop.preset_id).map((m, i) => personValues(m.template, m.count, i + 1));
  const team = db.prepare(`${select} ${OF_TEAM} ORDER BY sort, rowid`).all(projectId);
  if (team.length !== want.length || !team.every((row, i) => same(row, want[i]))) return false;
  const others = db.prepare(`${select} project_id=?1 AND id NOT IN (SELECT id FROM people WHERE ${OF_TEAM})`).all(projectId) as { sort: number }[];
  // Its place among the people is not the owner's to change, so whatever it is counts as untouched.
  return others.length === 0 || (others.length === 1
    && same(others[0], { ...personValues(MAINTAINER.template, 1, others[0].sort), name: MAINTAINER.name }));
}

/** The undo tables whose lines are a change to one loop: its values and people, and its start and stop. */
const LOOP_TABLES = ['project_loops', 'loops'] as const;

/**
 * The name of the first loop, in the list's order, that the owner added to the project or changed, beside Build, which is
 * judged on its own; null when there is none. A loop that is not shown (`SHOWN_LOOP`) counts as untouched whatever was
 * done to it. Of the others, a loop with a change still standing in the undo log is the owner's, and every loop they added
 * has one. So is a loop that is not a team's checking loop and is not as `addLookAfterLoop` makes it. Its person is
 * `teamIsUntouched`'s to judge.
 */
export function ownersLoop(db: DatabaseSync, projectId: string): string | null {
  const loops = db.prepare(`SELECT * FROM loops l WHERE l.project_id=? AND l.id<>l.project_id AND ${SHOWN_LOOP} ORDER BY l.sort, l.id`)
    .all(projectId) as Record<string, unknown>[];
  const found = loops.find((loop) => {
    if (LOOP_TABLES.some((table) => standingLines(db, table, loop.id as string).length > 0)) return true;
    return loop.of_team !== 1 && !Object.entries(LOOK_AFTER).every(([k, v]) => loop[k] === v);
  });
  return found ? (found.name as string) : null;
}
