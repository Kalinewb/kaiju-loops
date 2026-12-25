// Who takes a ready task, when a runner claims it, and who checks the built change (docs/design/screens.md, "Who gets
// what"). The project's rules are read in order and shared/assign.ts says which one holds; this file finds the people and
// the setting that rule names and the reason to record. Nothing is written here: claim.ts hands the first person to the
// claim event, which stores it, and payload.ts gives the review to the second.
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_RULES, assignTask } from '../../shared/assign.ts';
import type { AssignMatch, AssignRule } from '../../shared/assign.ts';
import type { Cause } from '../../shared/flow.ts';
import { sensitiveHits } from '../../shared/risk.ts';
import type { Area } from '../../shared/risk.ts';
import type { Tier } from '../../shared/runner-api.ts';
import { storedList } from './stored-list.ts';

export interface Assignee { id: string; name: string; model_tier: Tier }

/** What the claim goes by: who, the tier a rule asked for (the task's own still wins) and the reason to record. */
export interface Chosen { person: Assignee; ruleTier?: Tier; reason: Cause }

/** The columns of a task that the rules read. */
export interface AssignableTask {
  id: string; project_id: string; kind: string; title: string; body?: unknown; size?: unknown; files?: unknown;
  attempts_count: number; assign_mode?: unknown; assignee_person_id: string | null;
}

const SIZES = ['S', 'M', 'L'];
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * A stored match as the rules read it, or null when it is not one: not an object, a key nobody knows, a value of the wrong
 * kind. Such a rule is skipped by the caller, never treated as one that matches everything. The count of failures is stored
 * as `failed_min` (`failedMin` is read too). Areas are compared in lower case.
 */
export function readMatch(stored: string): AssignMatch | null {
  let raw: unknown;
  try { raw = JSON.parse(stored); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const given = raw as Record<string, unknown>;
  if ('failed_min' in given && 'failedMin' in given) return null;
  const out: AssignMatch = {};
  for (const [key, v] of Object.entries(given)) {
    if (key === 'area' && nonEmpty(v)) out.area = v.trim().toLowerCase();
    else if (key === 'kind' && nonEmpty(v)) out.kind = v.trim();
    else if ((key === 'failed_min' || key === 'failedMin') && Number.isInteger(v) && (v as number) >= 0) out.failedMin = v as number;
    else if (key === 'size' && typeof v === 'string' && SIZES.includes(v)) out.size = v as AssignMatch['size'];
    else if (key === 'words' && Array.isArray(v) && v.every(nonEmpty)) out.words = v.map((w: string) => w.trim());
    else return null;
  }
  return out;
}

interface StoredRule {
  id: string; sort: number; match: string; person_id: string | null; tier: Tier | null; then_person_id: string | null; label_tech: string; label_plain: string;
}

// The loop a person works in. One with no loop is the Build loop's, whose id is the project's.
const LOOP_OF = 'coalesce(loop_id, project_id)';

/** Which loop goes by a rule that names this person first: the Build loop, another loop that takes work, or none. */
export type RuleLoop = { loop: 'build' } | { loop: 'other'; name: string } | { loop: 'none' };

/**
 * The loop that goes by a rule whose first person is this one. A rule is passed over by every loop but that person's, and a
 * loop that checks takes no tasks, so nothing goes by a rule for somebody there. A person who is not there says nothing.
 */
export function ruleLoop(db: DatabaseSync, personId: string): RuleLoop {
  const row = db.prepare(`SELECT p.project_id, p.loop, l.name, l.job FROM (SELECT project_id, ${LOOP_OF} AS loop FROM people WHERE id=?) p
    LEFT JOIN loops l ON l.id=p.loop`).get(personId) as { project_id: string; loop: string; name: string | null; job: string | null } | undefined;
  if (row?.job === 'check') return { loop: 'none' };
  return row && row.loop !== row.project_id ? { loop: 'other', name: row.name ?? '' } : { loop: 'build' };
}

/** The project's rules in their order, without those whose match cannot be read. */
function storedRules(db: DatabaseSync, projectId: string, loopId: string | null): { rules: AssignRule[]; any: boolean } {
  const rows = db.prepare('SELECT id, sort, match, person_id, tier, then_person_id, label_tech, label_plain FROM assign_rules WHERE project_id=? ORDER BY sort, rowid')
    .all(projectId) as unknown as StoredRule[];
  const elsewhere = db.prepare(`SELECT 1 FROM people WHERE id=? AND ${LOOP_OF}<>?`);
  const rules: AssignRule[] = [];
  for (const r of rows) {
    const match = readMatch(r.match);
    // A rule that names a person of another loop is passed over.
    if (!match || (loopId !== null && r.person_id && elsewhere.get(r.person_id, loopId))) continue;
    rules.push({
      id: r.id, sort: r.sort, match, personId: r.person_id ?? '', ...(r.tier ? { tier: r.tier } : {}),
      ...(r.then_person_id ? { thenPersonId: r.then_person_id } : {}), labelTech: r.label_tech, labelPlain: r.label_plain,
    });
  }
  return { rules, any: rows.length > 0 };
}

/** The names, in lower case, of the project's sensitive areas that these files (a stored list) hit. */
function areasOf(db: DatabaseSync, projectId: string, files: unknown): string[] {
  const areas: Area[] = (db.prepare('SELECT name, globs FROM sensitive_areas WHERE project_id=? ORDER BY sort, rowid').all(projectId) as { name: string; globs: string }[])
    .map((a) => ({ name: a.name, globs: storedList(a.globs) }));
  return sensitiveHits(storedList(typeof files === 'string' ? files : undefined), areas).map((h) => h.name.toLowerCase());
}

/**
 * The first rule that holds for the task, among those the loop goes by (null: all of them), with areas judged by `files`.
 * With no stored rules the default ones are tried, and `fromDefaults` says that the people they name are templates.
 */
function holdingRule(db: DatabaseSync, task: AssignableTask, loopId: string | null, files: unknown) {
  const stored = storedRules(db, task.project_id, loopId);
  const fromDefaults = !stored.any;
  const assignment = assignTask({
    id: task.id, kind: task.kind, size: SIZES.includes(String(task.size)) ? task.size as 'S' | 'M' | 'L' : undefined, failedAttempts: task.attempts_count,
    title: task.title, body: typeof task.body === 'string' ? task.body : undefined, areas: areasOf(db, task.project_id, files),
  }, fromDefaults ? DEFAULT_RULES : stored.rules);
  return { assignment, fromDefaults };
}

// ?1 is the project and ?2 the loop whose people are asked (null asks them all). A person with no loop is the Build loop's.
const PERSON = `SELECT id, name, model_tier FROM people WHERE project_id=?1 AND working=1 AND (?2 IS NULL OR ${LOOP_OF}=?2)`;
/** A working person of the loop by id, or by template. The task's own person comes first when it fits. */
const byId = (db: DatabaseSync, projectId: string, loopId: string | null, id: string | null): Assignee | undefined =>
  id ? db.prepare(`${PERSON} AND id=?3`).get(projectId, loopId, id) as Assignee | undefined : undefined;
function byTemplate(db: DatabaseSync, task: AssignableTask, loopId: string | null, template: string): Assignee | undefined {
  const own = task.assignee_person_id
    ? db.prepare(`${PERSON} AND id=?3 AND template=?4`).get(task.project_id, loopId, task.assignee_person_id, template) as Assignee | undefined : undefined;
  return own ?? db.prepare(`${PERSON} AND template=?3 ORDER BY sort, rowid LIMIT 1`).get(task.project_id, loopId, template) as Assignee | undefined;
}

const dropStop = (text: string) => text.replace(/[.!?]+$/, '');

/**
 * Who takes this task and why, or null when the project has nobody to give it to (the claim then goes as it always did).
 *
 * A task the owner gave to a person keeps them (`assign_manual`). Otherwise the project's rules are tried in order and the
 * first that holds decides (`assign_rule`); with no rules at all the default ones are used, each naming a template, and a
 * rule whose person is missing or not working falls back to the first working engineer. When no rule holds, the task keeps
 * its person, or goes to the first working engineer (`assign_free`). A rule's second person takes no part in this: they
 * check the built change (`secondPerson`).
 *
 * With `loopId`, only the people of that loop are given work; the owner's own choice still stands.
 */
export function chooseAssignee(db: DatabaseSync, task: AssignableTask, loopId: string | null = null): Chosen | null {
  // The owner's choice stands, even for a person who is not working at the moment.
  const chosen = task.assign_mode === 'manual' && task.assignee_person_id
    ? db.prepare('SELECT id, name, model_tier FROM people WHERE id=?').get(task.assignee_person_id) as Assignee | undefined : undefined;
  if (chosen) return { person: chosen, reason: { code: 'assign_manual', params: { person: chosen.name } } };

  const { assignment, fromDefaults } = holdingRule(db, task, loopId, task.files);

  const engineer = () => byTemplate(db, task, loopId, 'engineer');
  if (!assignment.rule) {
    const person = byId(db, task.project_id, loopId, task.assignee_person_id) ?? engineer();
    return person ? { person, reason: { code: 'assign_free', params: { person: person.name } } } : null;
  }
  const person = (fromDefaults ? byTemplate(db, task, loopId, assignment.personId!) : byId(db, task.project_id, loopId, assignment.personId)) ?? engineer();
  if (!person) return null;
  return {
    person, ...(assignment.tier ? { ruleTier: assignment.tier } : {}),
    reason: { code: assignment.reason.code, params: { person: person.name, rule: assignment.reason.tech, label: dropStop(assignment.reason.plain) } },
  };
}

/**
 * The id of the person who checks a built change in place of the usual Reviewer: the second person of the first rule that
 * holds for its task, or undefined when the usual Reviewer checks. The rules are those the loop that built it goes by, areas
 * are judged by the files the attempt really changed, and it counts for a task the owner gave to somebody by hand too.
 * The person must be working, may be in any loop of the project, and is never the attempt's own builder.
 */
export function secondPerson(db: DatabaseSync, attemptId: string): string | undefined {
  const built = db.prepare('SELECT task_id, loop_id, person_id, files_changed FROM attempts WHERE id=?').get(attemptId) as
    { task_id: string; loop_id: string | null; person_id: string | null; files_changed: string } | undefined;
  const task = built && db.prepare('SELECT * FROM tasks WHERE id=?').get(built.task_id) as AssignableTask | undefined;
  if (!task) return undefined;
  // An attempt with no loop is the Build loop's.
  const { assignment, fromDefaults } = holdingRule(db, task, built.loop_id ?? task.project_id, built.files_changed);
  if (!assignment.thenPersonId) return undefined;
  const found = db.prepare(`SELECT id FROM people WHERE project_id=?1 AND working=1 AND ${fromDefaults ? 'template' : 'id'}=?2 AND id IS NOT ?3 ORDER BY sort, rowid LIMIT 1`)
    .get(task.project_id, assignment.thenPersonId, built.person_id) as { id: string } | undefined;
  return found?.id;
}
