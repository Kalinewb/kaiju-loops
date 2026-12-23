// The four "Who gets what" rules a project starts with, given when its setup is finished (docs/design/screens.md, Loop page).
// With no stored rules the engine follows shared/assign's DEFAULT_RULES silently; this stores them so the owner can see, edit and reorder them.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_RULES } from '../../shared/assign.ts';
import { DEFAULT_AREAS } from './areas-default.ts';
import { OF_TEAM } from './team.ts';

/** The area the first rule watches: the default 'database changes' area, in lower case as the assignment compares it. */
const DATABASE_AREA = DEFAULT_AREAS.find((a) => a.name === 'database changes')!.name.toLowerCase();

interface Wanted { sort: number; match: string; person_id: string; tier: string | null; then_person_id: string | null; label_tech: string; label_plain: string }

/** The first working person of the team with this template. Those of the project's other loops are not named: the Build loop passes such a rule over. */
const firstWorking = (db: DatabaseSync, projectId: string, template: string): string | null =>
  (db.prepare(`SELECT id FROM people WHERE ${OF_TEAM} AND working=1 AND template=?2 ORDER BY sort, rowid LIMIT 1`).get(projectId, template) as { id: string } | undefined)?.id ?? null;

/** What giveRulesIfNone would write now, or null when the team has no working engineer. */
function wanted(db: DatabaseSync, projectId: string): Wanted[] | null {
  const engineer = firstWorking(db, projectId, 'engineer');
  if (!engineer) return null;
  const reviewer = firstWorking(db, projectId, 'database-reviewer');
  return DEFAULT_RULES.map((r, i) => ({
    sort: i + 1,
    match: JSON.stringify(i === 0 ? { ...r.match, area: DATABASE_AREA } : r.match),
    person_id: engineer, tier: r.tier ?? null, then_person_id: r.thenPersonId ? reviewer : null,
    label_tech: r.labelTech, label_plain: r.labelPlain,
  }));
}

/** Adds the default rules when the project has none at all and its team has a working engineer (Undo of Finish leaves them, so finishing again adds none). */
export function giveRulesIfNone(db: DatabaseSync, projectId: string): number {
  if (db.prepare('SELECT 1 FROM assign_rules WHERE project_id=?').get(projectId)) return 0;
  const rules = wanted(db, projectId);
  if (!rules) return 0;
  const insert = db.prepare('INSERT INTO assign_rules (id, project_id, sort, match, person_id, tier, then_person_id, label_tech, label_plain) VALUES (?,?,?,?,?,?,?,?,?)');
  for (const r of rules) insert.run(randomUUID(), projectId, r.sort, r.match, r.person_id, r.tier, r.then_person_id, r.label_tech, r.label_plain);
  return rules.length;
}

/** True when the project's rules are exactly what giveRulesIfNone would write now, so taking back the project's start may remove them. */
export function rulesAreUntouched(db: DatabaseSync, projectId: string): boolean {
  const want = wanted(db, projectId);
  if (!want) return false;
  const have = db.prepare('SELECT sort, match, person_id, tier, then_person_id, label_tech, label_plain FROM assign_rules WHERE project_id=? ORDER BY sort, rowid').all(projectId) as unknown as Wanted[];
  return have.length === want.length && have.every((h, i) => (Object.keys(want[i]) as (keyof Wanted)[]).every((k) => h[k] === want[i][k]));
}
