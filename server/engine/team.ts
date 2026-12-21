// The people of a preset (docs/UX.md, "Presets carry the complexity"): a project gets its team when its setup is
// finished. `addPersonFromTemplate` is the one function that adds a person from a ready-made job.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BUILTIN_PRESETS, PERSON_TEMPLATES } from '../../shared/presets.ts';
import type { TeamMember } from '../../shared/setup-schema.ts';

/** The preset a loop without a chosen team starts from. */
export const DEFAULT_PRESET_ID = 'product-team';

/**
 * Adds one person made from a template, at the end of the project's people. It stores what the "Add a person" route
 * stores for the same template with nothing typed, except `count`, which a preset sets. Returns the new person's id,
 * or null when the template is not known.
 */
export function addPersonFromTemplate(db: DatabaseSync, projectId: string, template: string, count = 1): string | null {
  const t = PERSON_TEMPLATES[template];
  if (!t) return null;
  const id = randomUUID();
  const { n } = db.prepare('SELECT coalesce(max(sort), 0) + 1 AS n FROM people WHERE project_id=?').get(projectId) as { n: number };
  const v = personValues(template, count, n);
  db.prepare(`INSERT INTO people (id, project_id, sort, template, job_line, instructions, name, count, may, runs, runs_arg, working,
      model_tier, provider_id, model_id, effort, spend_share) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, projectId, v.sort, v.template, v.job_line, v.instructions, v.name, v.count, v.may, v.runs, v.runs_arg, v.working,
      v.model_tier, v.provider_id, v.model_id, v.effort, v.spend_share);
  return id;
}

/** What a person made from a template is stored as; the one place that says it. */
function personValues(template: string, count: number, sort: number) {
  const t = PERSON_TEMPLATES[template];
  const needsNumber = t.runs === 'every_n_merges' || t.runs === 'every_minutes';
  return {
    template, sort, name: t.name, job_line: t.job_line, instructions: t.instructions, count, may: t.may, runs: t.runs,
    runs_arg: needsNumber ? (t.runs_arg ?? (t.runs === 'every_minutes' ? 10 : 5)) : null,
    working: 1, model_tier: t.model_tier, provider_id: null, model_id: null, effort: t.effort, spend_share: t.spend_share,
  };
}

/** The people of a preset: the stored row (the owner may have changed it), else the built-in one. */
function membersOf(db: DatabaseSync, presetId: string): TeamMember[] {
  const row = db.prepare('SELECT people FROM presets WHERE id=?').get(presetId) as { people: string } | undefined;
  if (row) return JSON.parse(row.people) as TeamMember[];
  return [...(BUILTIN_PRESETS.find((p) => p.id === presetId)?.people ?? [])];
}

/** Adds the people of a preset to a project, in the preset's order. Returns how many rows were added. */
export function addPeopleOfPreset(db: DatabaseSync, projectId: string, presetId: string): number {
  let added = 0;
  for (const m of membersOf(db, presetId)) if (addPersonFromTemplate(db, projectId, m.template, m.count)) added++;
  return added;
}

/**
 * Gives a project its team when it has none: the loop's preset, or the built-in "Product team" (whose id is then stored
 * on the loop). A project that already has people gets nobody added.
 */
export function giveTeamIfNone(db: DatabaseSync, projectId: string): void {
  if (db.prepare('SELECT 1 FROM people WHERE project_id=?').get(projectId)) return;
  const loop = db.prepare('SELECT preset_id FROM loops WHERE project_id=?').get(projectId) as { preset_id: string | null } | undefined;
  let presetId = loop?.preset_id ?? null;
  if (presetId === null) {
    presetId = DEFAULT_PRESET_ID;
    // The id needs its row; a database that was not seeded gets the built-in team first.
    const p = BUILTIN_PRESETS.find((b) => b.id === presetId)!;
    db.prepare("INSERT OR IGNORE INTO presets (id, name, line, people, defaults, builtin) VALUES (?, ?, ?, ?, '{}', 1)")
      .run(p.id, p.name, p.line, JSON.stringify(p.people));
    db.prepare('UPDATE loops SET preset_id=? WHERE project_id=?').run(presetId, projectId);
  }
  addPeopleOfPreset(db, projectId, presetId);
}

/**
 * True when the project's people are exactly the ones its loop's preset gives, none changed, added or removed. Such a
 * team can be made again by finishing the setup, so taking back the start of the project may remove it; any other team
 * is the owner's work and is kept.
 */
export function teamIsUntouched(db: DatabaseSync, projectId: string): boolean {
  const loop = db.prepare('SELECT preset_id FROM loops WHERE project_id=?').get(projectId) as { preset_id: string | null } | undefined;
  if (!loop?.preset_id) return false;
  const want = membersOf(db, loop.preset_id).filter((m) => PERSON_TEMPLATES[m.template]).map((m, i) => personValues(m.template, m.count, i + 1));
  const have = db.prepare(`SELECT template, sort, name, job_line, instructions, count, may, runs, runs_arg, working, model_tier, provider_id,
      model_id, effort, spend_share FROM people WHERE project_id=? ORDER BY sort, rowid`).all(projectId);
  return have.length === want.length && have.every((row, i) => JSON.stringify(Object.entries(row).sort()) === JSON.stringify(Object.entries(want[i]).sort()));
}
