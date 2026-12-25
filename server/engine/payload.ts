// What a runner is told about a job: the rows it needs, in the shape of shared/runner-api.ts.
import type { DatabaseSync } from 'node:sqlite';
import { assessChange } from '../../shared/risk.ts';
import type { Area, Assessment, Risk } from '../../shared/risk.ts';
import type { BuildPayload, CheckSpec, ChecksPayload, Effort, InstallSpec, JobKind, JobPayload, MergePayload, ProjectStage, ReviewPayload, RoleInfo, Tier } from '../../shared/runner-api.ts';
import { readProjectChecks, selectChecks } from '../../shared/check-layers.ts';
import { refusal } from '../http/refusal.ts';
import { secondPerson } from './assign.ts';
import { attemptFailure } from './attempt-failure.ts';
import { personInstructions } from './instructions.ts';
import { planPartText } from './plan-part.ts';
import { resumes } from './resume.ts';
import { storedChecks, storedList } from './stored-list.ts';

/** A run that costs more than this is stopped, whatever the provider. */
/** The kinds of job that belong to an attempt. */
export type AttemptJobKind = 'build' | 'checks' | 'review' | 'merge';

export const BUILD_MAX_USD = 5;
export const REVIEW_MAX_USD = 2;
export const BUILD_MAX_SECONDS = 30 * 60;
export const REVIEW_MAX_SECONDS = 10 * 60;
export const DEFAULT_CHECK_TIMEOUT_S = 600;

/**
 * Reads a project's check_config. Text that is not JSON, or not an object, gives no whole-suite commands and the default
 * timeout. A `full` item is plain text (which expects exit 0) or `{cmd, expect}`; anything else is left out. The timeout
 * counts only as a number above 0.
 */
export function readCheckConfig(json: string): { full: CheckSpec[]; timeout_s: number } {
  let config: { timeout_s?: unknown } = {};
  try { const parsed = JSON.parse(json) as unknown; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as typeof config; } catch { /* no usable config */ }
  const full = readProjectChecks(json).full;
  return { full, timeout_s: typeof config.timeout_s === 'number' && config.timeout_s > 0 ? config.timeout_s : DEFAULT_CHECK_TIMEOUT_S };
}
/** The longest install command that is kept. */
export const MAX_INSTALL_CHARS = 300;

/**
 * A usable install command, trimmed: text on one line of at most MAX_INSTALL_CHARS characters without control characters.
 * '' says there is none. Null for anything else.
 */
export function usableInstallCommand(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cmd = value.trim();
  return cmd.length <= MAX_INSTALL_CHARS && !/[\x00-\x08\x0a-\x1f\x7f\u2028\u2029]/.test(cmd) ? cmd : null;
}

/** A project's install command as stored in its check_config, or '' when it has none or what is there is not one line. */
export function readInstallCommand(json: string): string {
  let value: unknown;
  try { value = (JSON.parse(json) as { install?: unknown } | null)?.install; } catch { return ''; }
  const cmd = typeof value === 'string' ? value.trim() : '';
  return cmd.length <= MAX_INSTALL_CHARS && !/[\r\n]/.test(cmd) ? cmd : '';
}

/** The `install` key of a payload of a project with an install command, or no key. */
export function withInstall(checkConfig: string): { install?: InstallSpec } {
  const cmd = readInstallCommand(checkConfig);
  return cmd ? { install: { cmd, timeout_s: readCheckConfig(checkConfig).timeout_s } } : {};
}

/** Where a project's tests are, in the globs of shared/guard.ts (`*` crosses folders). */
export const DEFAULT_TEST_GLOBS = ['test/*', 'tests/*', '*/test/*', '*/tests/*', 'dev/tests/*', '*.test.*', '*.spec.*', '*_test.*'];
/** How much of the last failure the next engineer is told, and how much when broken change rules are part of it. */
const FAILURE_CHARS = 4000;
const BLOCKED_FAILURE_CHARS = 20_000;
/** The technical text at the front is shortened no further than this to make room for what follows it. */
const FAILURE_HEAD_MIN_CHARS = 500;

interface TaskRow {
  id: string; project_id: string; title: string; body: string; hint: string | null; checks: string; files: string; allow_test_edits: number; allow_paths: string; owner_allow_paths: string;
  model_tier: Tier | null; effort: Effort | null; assignee_person_id: string | null; priority: string; kind: string; attempts_count: number;
}
interface ProjectRow { id: string; key: string; name: string; repo_url: string | null; main_branch: string; stage: ProjectStage; check_config: string; owner_only_paths: string; protected_paths: string; test_paths: string; append_only_paths: string }
interface AttemptRow { id: string; task_id: string; n: number; branch: string | null; tier: Tier | null; head_sha: string | null; base_sha: string | null; machine_id: string | null; files_changed: string }

/**
 * A stored path list, sent as it is. It may hold something else than a list of text: the runner then fails the job
 * (runner/guard-facts.ts), so a bad value is never taken for "no paths".
 */
const storedPaths = (json: string) => {
  try { return JSON.parse(json) as string[]; } catch { return json as unknown as string[]; }
};

/** The id of the first listed model of this tier in a stored provider model list; damaged text or entries give none. */
export function listedModel(models: string | null | undefined, tier: Tier): string | undefined {
  if (!models) return undefined;
  let list: unknown;
  try { list = JSON.parse(models); } catch { return undefined; }
  if (!Array.isArray(list)) return undefined;
  for (const m of list) {
    if (m && typeof m === 'object' && (m as { tier?: unknown }).tier === tier && typeof (m as { id?: unknown }).id === 'string') return (m as { id: string }).id;
  }
  return undefined;
}

const STRENGTHS: readonly Tier[] = ['small', 'standard', 'strong'];

/**
 * The listed model to send for a run of this strength; `listedModel`'s exact one first. An 'openai-compat' provider is
 * asked for a model by name, so when it lists none of this strength the next stronger one is used, else the nearest weaker
 * one (also for a run the risk rules raised to strong: it has none stronger). Other kinds pick their own model from the
 * tier, so they get none.
 */
export function modelFor(kind: string | null | undefined, models: string | null | undefined, tier: Tier): string | undefined {
  const exact = listedModel(models, tier);
  if (exact !== undefined || kind !== 'openai-compat') return exact;
  const at = STRENGTHS.indexOf(tier);
  for (const near of [...STRENGTHS.slice(at + 1), ...STRENGTHS.slice(0, at).reverse()]) {
    const id = listedModel(models, near);
    if (id !== undefined) return id;
  }
  return undefined;
}

/** Higher goes first in the queues of jobs: repair, then Critical, then the rest by priority. */
export function jobPriority(t: { kind: string; priority: string }): number {
  if (t.kind === 'repair') return 40;
  return ({ critical: 30, high: 20, medium: 10, low: 0 } as Record<string, number>)[t.priority] ?? 10;
}

/** What the last failed attempt of the task says, for the next engineer's prompt. Empty when there was none. */
export function lastFailure(db: DatabaseSync, taskId: string): string | null {
  const a = db.prepare("SELECT id, n, outcome, fail_tech, review_verdict FROM attempts WHERE task_id=? AND ended_at IS NOT NULL AND outcome <> 'merged' AND fail_tech IS NOT NULL ORDER BY n DESC LIMIT 1").get(taskId) as
    { id: string; n: number; outcome: string; fail_tech: string; review_verdict: string | null } | undefined;
  // A taken-back change keeps what failed on its 'reverted' event; the later of that and a failed attempt tells the story.
  const rv = db.prepare("SELECT at, json_extract(data, '$.failure') AS failure FROM events WHERE task_id=? AND kind='reverted' ORDER BY at DESC, rowid DESC LIMIT 1").get(taskId) as { at: number; failure: string | null } | undefined;
  const endedAt = a ? (db.prepare('SELECT ended_at FROM attempts WHERE id=?').get(a.id) as { ended_at: number }).ended_at : null;
  if (rv?.failure && (endedAt === null || rv.at > endedAt)) return rv.failure;
  if (!a) return null;
  const { parts, rules } = attemptFailure(db, a);
  return withinLimit(parts, rules ? BLOCKED_FAILURE_CHARS : FAILURE_CHARS);
}

/**
 * Joins the parts of a failure, never longer than `limit`. The first part quotes the failing command, which can be long:
 * it is shortened first, so that what went wrong, in the parts after it, is kept. What still does not fit is cut from the end.
 */
function withinLimit(parts: string[], limit: number): string {
  const [head, ...rest] = parts;
  const full = parts.join('\n');
  if (full.length <= limit || !rest.length) return full.slice(0, limit);
  const after = rest.join('\n');
  const room = Math.max(FAILURE_HEAD_MIN_CHARS, limit - after.length - 1);
  const front = head.length > room ? `${head.slice(0, room - 1)}…` : head;
  return `${front}\n${after}`.slice(0, limit);
}

/**
 * The rules one change of this task is held to (shared/risk.ts): the project's stage, raised by one when `files` fall in
 * one of its sensitive areas. A task with no risk level counts as medium.
 */
export function assessAttempt(db: DatabaseSync, taskId: string, files: string[]): Assessment {
  const t = db.prepare('SELECT t.risk, t.project_id, p.stage FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id=?').get(taskId) as
    { risk: Risk | null; project_id: string; stage: ProjectStage };
  const areas: Area[] = (db.prepare('SELECT name, globs FROM sensitive_areas WHERE project_id=? ORDER BY sort, rowid').all(t.project_id) as { name: string; globs: string }[])
    .map((a) => ({ name: a.name, globs: storedList(a.globs) }));
  return assessChange({ stage: t.stage, risk: t.risk ?? 'medium', files, areas });
}

interface PersonRow { id: string; model_id: string | null; model_tier: Tier; effort: Effort; kind: string | null; models: string | null }
const PERSON_COLUMNS = 'p.id, p.model_id, p.model_tier, p.effort, v.kind, v.models';

const assignee = (db: DatabaseSync, task: TaskRow): PersonRow | undefined => task.assignee_person_id
  ? db.prepare(`SELECT ${PERSON_COLUMNS} FROM people p LEFT JOIN providers v ON v.id = p.provider_id WHERE p.id=?`).get(task.assignee_person_id) as PersonRow | undefined
  : undefined;

/** With `strong`, the risk rules ask for the strong tier: a person's own fixed model is used only when it is a strong one. */
function role(person: PersonRow | undefined, task: TaskRow, tier: Tier, strong = false): RoleInfo {
  const used: Tier = strong ? 'strong' : tier;
  const listed = modelFor(person?.kind, person?.models, used);
  const fixed = !strong || person?.model_tier === 'strong' ? person?.model_id : null;
  return { provider_kind: person?.kind ?? null, model: fixed ?? listed ?? null, tier: used, effort: task.effort ?? person?.effort ?? 'medium' };
}

/** The project's first working Reviewer, who runs its reviews; undefined when it has none. */
const firstReviewer = (db: DatabaseSync, projectId: string): PersonRow | undefined =>
  db.prepare(`SELECT ${PERSON_COLUMNS} FROM people p LEFT JOIN providers v ON v.id = p.provider_id WHERE p.project_id=? AND p.template='reviewer' AND p.working=1 ORDER BY p.sort, p.rowid LIMIT 1`).get(projectId) as PersonRow | undefined;

/** The person who checks in place of the Reviewer because a rule names them second, with whether they may change code. */
function ruleReviewer(db: DatabaseSync, attemptId: string): (PersonRow & { may: string }) | undefined {
  const id = secondPerson(db, attemptId);
  return id ? db.prepare(`SELECT ${PERSON_COLUMNS}, p.may FROM people p LEFT JOIN providers v ON v.id = p.provider_id WHERE p.id=?`).get(id) as unknown as PersonRow & { may: string } : undefined;
}

/**
 * The role of a review: the second person of the task's rule under "Who gets what" (`secondPerson`), else the project's first
 * working Reviewer (their provider, model, strength and effort), the tier raised to strong when the risk rules ask. With
 * neither, the review is run as the task's assignee, as a build is. `person_id` names whose settings these are, or null for
 * nobody. `instructions` are that second person's or Reviewer's own: what the owner wrote for an engineer is wrong for a
 * review, so a review run as the assignee carries none, and neither does one by a second person who may change code.
 */
function reviewRole(db: DatabaseSync, task: TaskRow, attemptId: string, tier: Tier, strong: boolean): { person_id: string | null; role: RoleInfo; instructions?: string } {
  const second = ruleReviewer(db, attemptId);
  const reviewer = second ?? firstReviewer(db, task.project_id);
  if (!reviewer) {
    const person = assignee(db, task);
    return { person_id: person?.id ?? null, role: role(person, task, tier, strong) };
  }
  const used: Tier = strong ? 'strong' : reviewer.model_tier;
  const fixed = !strong || reviewer.model_tier === 'strong' ? reviewer.model_id : null;
  return { person_id: reviewer.id, role: { provider_kind: reviewer.kind ?? null, model: fixed ?? modelFor(reviewer.kind, reviewer.models, used) ?? null, tier: used, effort: reviewer.effort }, ...(second?.may === 'code' ? {} : withInstructions(db, reviewer.id)) };
}

/** The review role of this attempt from the rows as they are now: the risk rules go by the files it really changed. */
function reviewOf(db: DatabaseSync, task: TaskRow, attempt: AttemptRow) {
  const tier = attempt.tier ?? task.model_tier ?? 'standard';
  return reviewRole(db, task, attempt.id, tier, assessAttempt(db, task.id, storedList(attempt.files_changed)).rules.reviewTier === 'strong');
}

/**
 * `reviewRole` for a review that is already queued: who reviews and how, as it is now, since the owner may have changed the
 * rules, the person or their AI provider while it waited. Undefined when the task or the attempt is gone.
 */
export function reviewRoleNow(db: DatabaseSync, taskId: string, attemptId: string): ReturnType<typeof reviewRole> | undefined {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as TaskRow | undefined;
  const attempt = db.prepare('SELECT * FROM attempts WHERE id=?').get(attemptId) as AttemptRow | undefined;
  return task && attempt ? reviewOf(db, task, attempt) : undefined;
}

/** The `instructions` key of a payload for this person, or no key when there is nothing to say. */
function withInstructions(db: DatabaseSync, personId: string | null): { instructions?: string } {
  const instructions = personInstructions(db, personId);
  return instructions ? { instructions } : {};
}

const LESSONS_MAX = 10;
const LESSON_CHARS = 300;

/**
 * The lessons a build or review is sent, from the owner's active ones for a project (and those of no project): first every
 * rule made from their feedback, however many, then at most 10 of the others. Both newest first, each text cut to 300 characters.
 */
export function lessonsSent(db: DatabaseSync, projectId: string): { id: string; text: string }[] {
  const rows = db.prepare(`SELECT id, text, id IN (SELECT outcome_ref FROM feedback WHERE outcome='rule' AND outcome_ref IS NOT NULL) AS is_rule
      FROM lessons WHERE active=1 AND (project_id=? OR project_id IS NULL) AND trim(text) <> '' ORDER BY rowid DESC`).all(projectId) as { id: string; text: string; is_rule: number }[];
  const sent = [...rows.filter((r) => r.is_rule), ...rows.filter((r) => !r.is_rule).slice(0, LESSONS_MAX)];
  return sent.map((r) => ({ id: r.id, text: r.text.slice(0, LESSON_CHARS) }));
}

/** The texts of the lessons a build or review of this project is sent, in the order of `lessonsSent`. */
export function lessonsFor(db: DatabaseSync, projectId: string): string[] {
  return lessonsSent(db, projectId).map((l) => l.text);
}

/** Counts one more use for each lesson that a build or review job of this project is sent; call it in the transaction that creates the job. */
export function countLessonsUsed(db: DatabaseSync, projectId: string): void {
  const count = db.prepare('UPDATE lessons SET used = used + 1 WHERE id=?');
  for (const l of lessonsSent(db, projectId)) count.run(l.id);
}

/** The most promises, and the most 'not included' items, that a build or review is sent. */
const PLAN_ITEMS_MAX = 40;

/**
 * The `promises` and `not_included` keys of a build or review: the open items of those kinds in the project's plan, in the
 * order of the Plan screen (server/routes/plan-items.ts). A list with nothing in it has no key.
 */
function planLimits(db: DatabaseSync, projectId: string): { promises?: string[]; not_included?: string[] } {
  const read = db.prepare(`SELECT text FROM plan_items WHERE project_id=? AND state='open' AND kind=?
    ORDER BY slice IS NULL, slice, rank, created_at, rowid LIMIT ?`);
  const of = (kind: 'promise' | 'not_included') => (read.all(projectId, kind, PLAN_ITEMS_MAX) as { text: string }[]).map((i) => i.text);
  const promises = of('promise');
  const notIncluded = of('not_included');
  return { ...(promises.length ? { promises } : {}), ...(notIncluded.length ? { not_included: notIncluded } : {}) };
}

/** The payload of a job of this kind for this attempt, from the rows as they are now. */
export function buildPayload(db: DatabaseSync, kind: AttemptJobKind, taskId: string, attemptId: string): JobPayload {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(taskId) as TaskRow | undefined;
  const attempt = db.prepare('SELECT * FROM attempts WHERE id=?').get(attemptId) as AttemptRow | undefined;
  if (!task || !attempt) throw refusal(404, 'runner_job_task_gone');
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(task.project_id) as unknown as ProjectRow;
  const base = {
    project: { id: project.id, key: project.key, name: project.name, repo_url: project.repo_url, main_branch: project.main_branch },
    task: { id: task.id, title: task.title, body: task.body, hint: task.hint, checks: storedChecks(task.checks), files: storedList(task.files), allow_test_edits: task.allow_test_edits === 1 },
    attempt: { id: attempt.id, n: attempt.n, branch: attempt.branch ?? `loop/${task.id}-a${attempt.n}` },
    ...withInstall(project.check_config),
  };
  const tier = attempt.tier ?? task.model_tier ?? 'standard';
  const lessons = kind === 'build' || kind === 'review' ? lessonsFor(db, project.id) : [];
  const withLessons = lessons.length ? { lessons } : {};
  const limits = kind === 'build' || kind === 'review' ? planLimits(db, project.id) : {};
  const partText = kind === 'build' || kind === 'review' ? planPartText(db, task.id, project.id) : null;
  const part = partText === null ? {} : { plan_part: partText };
  if (kind === 'build') {
    const p: BuildPayload = { kind, ...base, role: role(assignee(db, task), task, tier), last_failure: lastFailure(db, task.id), max_seconds: BUILD_MAX_SECONDS, max_usd: BUILD_MAX_USD, ...withLessons, ...part, ...limits, ...withInstructions(db, task.assignee_person_id), ...(resumes(db, task.id, attempt.n) ? { resume: true as const } : {}) };
    return p;
  }
  if (kind === 'checks') {
    // The project's own test paths add to the usual ones and never replace them.
    const tests = storedPaths(project.test_paths);
    const p: ChecksPayload = {
      kind, ...base, base_sha: attempt.base_sha ?? '', head_sha: attempt.head_sha ?? '', timeout_s: readCheckConfig(project.check_config).timeout_s,
      layers: selectChecks(assessAttempt(db, task.id, storedList(attempt.files_changed)).rules.tests, readProjectChecks(project.check_config)),
      ownerOnlyGlobs: storedPaths(project.owner_only_paths), protectedGlobs: storedPaths(project.protected_paths),
      testGlobs: Array.isArray(tests) ? [...DEFAULT_TEST_GLOBS, ...tests] : tests, appendOnlyGlobs: storedPaths(project.append_only_paths),
      allowPaths: storedPaths(task.allow_paths), ownerAllowPaths: storedPaths(task.owner_allow_paths),
      // A second test run of the same attempt: the one before may have left files behind.
      ...(db.prepare("SELECT 1 FROM jobs WHERE attempt_id=? AND kind='checks' LIMIT 1").get(attempt.id) ? { again: true as const } : {}),
    };
    return p;
  }
  if (kind === 'review') {
    const p: ReviewPayload = { kind, ...base, ...reviewOf(db, task, attempt), base_sha: attempt.base_sha ?? '', head_sha: attempt.head_sha ?? '', max_seconds: REVIEW_MAX_SECONDS, max_usd: REVIEW_MAX_USD, ...withLessons, ...part, ...limits };
    return p;
  }
  // The merge, like the review, goes by the files the attempt really changed.
  const p: MergePayload = {
    kind, ...base, head_sha: attempt.head_sha ?? '', project_stage: assessAttempt(db, task.id, storedList(attempt.files_changed)).effective,
    timeout_s: readCheckConfig(project.check_config).timeout_s,
  };
  return p;
}
