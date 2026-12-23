// The people of a preset (docs/UX.md, "Presets carry the complexity"): a project gets its team when its setup is
// finished, and choosing another preset afterwards changes the team (`swapTeam`). Nobody is deleted: a job the new preset
// does not have rests. `addPersonFromTemplate` is the one function that adds a person from a ready-made job.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BUILTIN_PRESETS, PERSON_TEMPLATES, personFromTemplate } from '../../shared/presets.ts';
import { defaultsOf, TEAM_MAX, type TeamMember } from '../../shared/setup-schema.ts';

/** The preset a loop without a chosen team starts from. */
export const DEFAULT_PRESET_ID = 'product-team';

/** The stored column values of one person (everything but id, project and sort). */
export interface PersonRow {
  template: string; name: string; job_line: string; instructions: string; may: string; runs: string; runs_arg: number | null;
  working: number; model_tier: string; provider_id: string | null; model_id: string | null; effort: string; spend_share: number; count: number;
}

/**
 * The one insert of a person: takes the next `sort` of the project's people (largest plus one), makes the id, stores the
 * row and returns the id. The people route and a preset's people both add through it.
 */
export function insertPerson(db: DatabaseSync, projectId: string, row: PersonRow): string {
  const id = randomUUID();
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

/**
 * The SQL condition for the people of a project's Build loop (`?1` is the project's id): those with no loop or with its
 * id. A preset is the Build loop's team, so the people of the project's other loops are never read or changed here.
 */
const OF_BUILD = 'project_id=?1 AND coalesce(loop_id, project_id)=?1';

const engineersWorking = (db: DatabaseSync, projectId: string): number =>
  (db.prepare(`SELECT coalesce(sum(count), 0) AS n FROM people WHERE ${OF_BUILD} AND template='engineer' AND working=1`).get(projectId) as { n: number }).n;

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
  const people = db.prepare(`SELECT id, template, working, count FROM people WHERE ${OF_BUILD} ORDER BY sort, rowid`)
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
 * Gives a project's Build loop its team when it has none: the loop's preset, or the built-in "Product team" (whose id is then stored
 * on the loop). The loop then lets all of the team's engineers work. A Build loop that already has people gets nobody
 * added and keeps its number.
 */
export function giveTeamIfNone(db: DatabaseSync, projectId: string): void {
  if (db.prepare(`SELECT 1 FROM people WHERE ${OF_BUILD}`).get(projectId)) return;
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
  letEveryEngineerWork(db, projectId);
}

/**
 * Lets as many engineers work as the new team has. A number other than the loop form's default is the owner's choice and
 * is kept; so is the number for a team without engineers, because triage and lead work use the same limit.
 */
function letEveryEngineerWork(db: DatabaseSync, projectId: string): void {
  const { n } = db.prepare(`SELECT coalesce(sum(count), 0) AS n FROM people WHERE ${OF_BUILD} AND template='engineer'`).get(projectId) as { n: number };
  if (n === 0) return;
  db.prepare('UPDATE loops SET engineers_max=? WHERE id=? AND engineers_max=?')
    .run(Math.min(n, TEAM_MAX), projectId, defaultsOf('loop').engineers_max as number);
}

/**
 * True when the project's people are exactly the ones its loop's preset gives, none changed, added or removed. Such a
 * team can be made again by finishing the setup, so taking back the start of the project may remove it; any other team
 * is the owner's work and is kept.
 */
export function teamIsUntouched(db: DatabaseSync, projectId: string): boolean {
  const loop = db.prepare('SELECT preset_id FROM loops WHERE id=?').get(projectId) as { preset_id: string | null } | undefined;
  if (!loop?.preset_id) return false;
  const want = membersOf(db, loop.preset_id).map((m, i) => personValues(m.template, m.count, i + 1));
  const have = db.prepare(`SELECT template, sort, name, job_line, instructions, count, may, runs, runs_arg, working, model_tier, provider_id,
      model_id, effort, spend_share FROM people WHERE project_id=? ORDER BY sort, rowid`).all(projectId);
  return have.length === want.length && have.every((row, i) => JSON.stringify(Object.entries(row).sort()) === JSON.stringify(Object.entries(want[i]).sort()));
}
