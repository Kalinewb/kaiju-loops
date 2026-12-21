// The lead's answer (docs/ARCHITECTURE.md sections 4 and 5; ported from the Python block in the loop scripts'
// coord.sh that applies "updates", its SETTABLE list and its dep_cycle refusal). The answer is model output: it is
// read in full first, only the fields in the schema are read, the others are reported as ignored, and an answer that
// cannot be read writes nothing. Each update is then checked on its own, so one bad update does not stop the others.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Words } from '../../../shared/api.ts';
import type { Priority } from '../../../shared/pick.ts';
import type { Tier } from '../../../shared/runner-api.ts';
import { record } from '../../changes.ts';
import { getTask, inTransaction } from '../apply.ts';
import type { TaskRow } from '../apply.ts';
import type { EngineContext } from '../context.ts';

type Effort = 'low' | 'medium' | 'high' | 'max';
const PRIORITIES: readonly Priority[] = ['critical', 'high', 'medium', 'low'];
const TIERS: readonly Tier[] = ['small', 'standard', 'strong'];
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'max'];

/** What the lead may set on a task. Stage, checks, files, attempts, assignee and risk are never in this list. */
export const SETTABLE = ['priority', 'priority_reason', 'model_tier', 'effort', 'allow_test_edits', 'deps'] as const;
type Settable = typeof SETTABLE[number];
const UPDATE_FIELDS: readonly string[] = ['id', 'why', ...SETTABLE];

export interface LeadUpdate {
  id: string;
  why: string;
  priority?: Priority;
  priority_reason?: string;
  model_tier?: Tier;
  effort?: Effort;
  allow_test_edits?: boolean;
  deps?: string[];
}

const object = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
/** Strict structured output asks for every property; a field the lead does not want to change is null. */
const orNull = (type: string, extra: object = {}) => ({ type: [type, 'null'], ...extra });

export const LEAD_SCHEMA = object({
  updates: {
    type: 'array', description: 'The tasks to change, each with the reason. A field that stays as it is is null.',
    items: object({
      id: { type: 'string', description: 'The id of the task.' },
      why: { type: 'string', description: 'One or two sentences: why this change.' },
      priority: orNull('string', { enum: [...PRIORITIES, null], description: 'The order the work is done in, set from the goals.' }),
      priority_reason: orNull('string', { description: 'Why this priority.' }),
      model_tier: orNull('string', { enum: [...TIERS, null], description: 'How strong a model builds it.' }),
      effort: orNull('string', { enum: [...EFFORTS, null], description: 'How much thinking the work gets.' }),
      allow_test_edits: orNull('boolean', { description: 'True when the task has to change existing tests.' }),
      deps: orNull('array', { items: { type: 'string' }, description: 'The ids of the tasks of this project that must be merged first. The whole list replaces the old one.' }),
    }),
  },
});

// ---------- the wordings ----------
// Kept here as pm.ts keeps its own. `tech` is exact; `plain` never repeats anything the model wrote or an id, so it
// holds no id, command or path. Where it names tasks it uses their titles.

const PRIORITY_NAME: Record<Priority, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const PRIORITY_ORDER: Record<Priority, string> = {
  critical: 'so it is taken before everything except repairs',
  high: 'so among tasks for the same goal it is taken before Medium and Low ones',
  medium: 'so among tasks for the same goal it is taken after High ones and before Low ones',
  low: 'so among tasks for the same goal it is taken after the others',
};
const FIELD_PLAIN: Record<Settable, string> = {
  priority: 'its priority', priority_reason: 'the reason for its priority', model_tier: 'how strong a model builds it',
  effort: 'how much thinking it gets', allow_test_edits: 'whether it may change existing tests', deps: 'what it waits for',
};

interface Params { detail?: string; priority?: Priority; fields?: Settable[]; circle?: string[]; circleTitles?: string[] }
const named = (names: string[] = []) => names.map((n) => `"${n}"`).join(', then ');
const fieldsPlain = (f: Settable[] = []) => f.map((x) => FIELD_PLAIN[x]).join(', ').replace(/, ([^,]*)$/, ' and $1');

const WORDS = {
  lead_priority: {
    tech: (p: Params) => `${p.priority} (lead): ${p.detail}`,
    plain: (p: Params) => `The lead marked it ${PRIORITY_NAME[p.priority ?? 'medium']}, ${PRIORITY_ORDER[p.priority ?? 'medium']}.`,
  },
  lead_moved: {
    tech: (p: Params) => `lead changed ${(p.fields ?? []).join(', ')} · ${p.detail}`,
    plain: (p: Params) => `The lead changed ${fieldsPlain(p.fields)} for this task.`,
  },
  lead_ignored: {
    tech: (p: Params) => `lead answer: ignored field(s) that are not allowed: ${p.detail}`,
    plain: () => 'The lead also tried to change things it may not change. Those were left as they were.',
  },
  lead_invalid: {
    tech: (p: Params) => `lead answer refused: ${p.detail}`,
    plain: () => 'The answer from the lead could not be used, so nothing was changed.',
  },
  lead_skip_unknown: {
    tech: (p: Params) => `lead update skipped: no task ${p.detail} in this project`,
    plain: () => 'The lead named a task that is not in this project, so that change was skipped. Nothing was changed for it.',
  },
  lead_skip_closed: {
    tech: (p: Params) => `lead update skipped: task ${p.detail}`,
    plain: () => 'The lead named a task that is already finished or dropped, so that change was skipped. Nothing was changed for it.',
  },
  lead_deps_unknown: {
    tech: (p: Params) => `lead deps refused: no task ${p.detail} in this project; the deps are unchanged`,
    plain: () => 'The lead made this task wait for a task that is not in this project, so what it waits for is unchanged.',
  },
  lead_deps_circle: {
    tech: (p: Params) => `lead deps refused: a circle (${(p.circle ?? []).join(' -> ')}); the deps are unchanged`,
    plain: (p: Params) => (p.circle ?? []).length === 2 && p.circle?.[0] === p.circle?.[1]
      ? 'The lead made this task wait for itself, so it could never start. What it waits for is unchanged.'
      : `The lead made these tasks wait for each other in a circle, so none of them could start: ${named(p.circleTitles)}. What the task waits for is unchanged.`,
  },
} satisfies Record<string, { tech(p: Params): string; plain(p: Params): string }>;

export type LeadCode = keyof typeof WORDS;
export const LEAD_CODES = Object.keys(WORDS) as LeadCode[];
export interface LeadText extends Words { code: LeadCode }

export function leadWords(code: LeadCode, params: Params = {}): LeadText {
  return { code, tech: WORDS[code].tech(params), plain: WORDS[code].plain(params) };
}

// ---------- reading the answer ----------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => (list as readonly unknown[]).includes(v);
const MAX_UPDATES = 200;

/** The allowed fields of every update, what is wrong with them, and the names of everything else the answer held. */
export function readLeadAnswer(raw: unknown): { updates: LeadUpdate[] | null; problems: string[]; ignored: string[] } {
  if (!isObject(raw)) return { updates: null, problems: ['the answer is not a JSON object'], ignored: [] };
  const ignored = Object.keys(raw).filter((k) => k !== 'updates');
  if (!Array.isArray(raw.updates)) return { updates: null, problems: ['updates must be a list'], ignored };
  if (raw.updates.length > MAX_UPDATES) return { updates: null, problems: [`updates holds more than ${MAX_UPDATES} entries`], ignored };
  const problems: string[] = [];
  const updates: LeadUpdate[] = [];
  raw.updates.forEach((r: unknown, i) => {
    const at = `updates[${i}]`;
    if (!isObject(r)) { problems.push(`${at} is not an object`); return; }
    ignored.push(...Object.keys(r).filter((k) => !UPDATE_FIELDS.includes(k)).map((k) => `${at}.${k}`));
    const u: LeadUpdate = { id: '', why: '' };
    if (typeof r.id !== 'string' || !r.id.trim()) problems.push(`${at}.id must be a task id`); else u.id = r.id.trim();
    if (typeof r.why !== 'string' || !r.why.trim()) problems.push(`${at}.why must be a text that says why`); else u.why = r.why.trim();
    // A null is a field that stays as it is.
    const set = (field: Settable) => r[field] !== undefined && r[field] !== null;
    if (set('priority')) { if (oneOf(PRIORITIES, r.priority)) u.priority = r.priority; else problems.push(`${at}.priority must be one of ${PRIORITIES.join(', ')}`); }
    if (set('model_tier')) { if (oneOf(TIERS, r.model_tier)) u.model_tier = r.model_tier; else problems.push(`${at}.model_tier must be one of ${TIERS.join(', ')}`); }
    if (set('effort')) { if (oneOf(EFFORTS, r.effort)) u.effort = r.effort; else problems.push(`${at}.effort must be one of ${EFFORTS.join(', ')}`); }
    if (set('priority_reason')) {
      if (typeof r.priority_reason === 'string' && r.priority_reason.trim()) u.priority_reason = r.priority_reason.trim();
      else problems.push(`${at}.priority_reason must be a text that says why`);
    }
    if (set('allow_test_edits')) { if (typeof r.allow_test_edits === 'boolean') u.allow_test_edits = r.allow_test_edits; else problems.push(`${at}.allow_test_edits must be true or false`); }
    if (set('deps')) {
      if (Array.isArray(r.deps) && r.deps.every((d) => typeof d === 'string' && d.trim())) u.deps = [...new Set((r.deps as string[]).map((d) => d.trim()))].sort();
      else problems.push(`${at}.deps must be a list of task ids`);
    }
    updates.push(u);
  });
  return { updates: problems.length ? null : updates, problems, ignored };
}

// ---------- applying the answer ----------

/** Field names come from the model, so the list of them is kept short. */
const listed = (names: string[]) => names.slice(0, 20).map((n) => n.slice(0, 60));

export interface LeadApplied { id: string; changeId: string; kind: 'priority' | 'moved'; fields: Settable[]; text: LeadText; refused: LeadText | null }
export interface LeadNote extends LeadText { id: string }
export type LeadResult =
  | { ok: true; applied: LeadApplied[]; skipped: LeadNote[]; refused: LeadNote[]; ignored: string[]; report: LeadText | null }
  | ({ ok: false; ignored: string[] } & LeadText);

const depsOf = (db: DatabaseSync, id: string) => (db.prepare('SELECT dep_id FROM task_deps WHERE task_id=? ORDER BY dep_id').all(id) as { dep_id: string }[]).map((r) => r.dep_id);
/** The row as the undo log keeps it: the task, with what it waits for (which lives in its own table). */
const snapshot = (db: DatabaseSync, task: TaskRow): Record<string, unknown> => ({ ...task, deps: depsOf(db, task.id) });

/**
 * The tasks that form a circle if `taskId` waited for `deps`, as a path from `taskId` back to itself, or [] when none
 * does. A task that waits for itself is the circle [taskId, taskId]. Reads task_deps, with this task's own row replaced.
 */
function depCircle(db: DatabaseSync, taskId: string, deps: string[]): string[] {
  const next = db.prepare('SELECT dep_id FROM task_deps WHERE task_id=? ORDER BY dep_id');
  const seen = new Set<string>();
  const walk = (id: string, path: string[]): string[] => {
    if (id === taskId) return [...path, id];
    if (seen.has(id)) return [];
    seen.add(id);
    for (const { dep_id } of next.all(id) as { dep_id: string }[]) {
      const found = walk(dep_id, [...path, id]);
      if (found.length) return found;
    }
    return [];
  };
  for (const d of deps) {
    const found = walk(d, [taskId]);
    if (found.length) return found;
  }
  return [];
}

/**
 * Applies the lead's answer, in one transaction with one undo line and one event per updated task. An answer that
 * cannot be read writes nothing; an update that names no usable task is skipped; a deps list that would close a circle
 * is refused for that update while its other fields are applied.
 */
export function applyLead(ctx: EngineContext, projectId: string, raw: unknown, by: { personId?: string } = {}): LeadResult {
  return inTransaction(ctx, (ob): LeadResult => {
    const { db } = ctx;
    const read = readLeadAnswer(raw);
    const ignored = listed(read.ignored);
    if (!read.updates) return { ok: false, ignored, ...leadWords('lead_invalid', { detail: read.problems.slice(0, 8).join('; ') }) };
    const project = db.prepare('SELECT key FROM projects WHERE id=?').get(projectId) as { key: string } | undefined;
    if (!project) return { ok: false, ignored, ...leadWords('lead_invalid', { detail: 'no such project' }) };

    const applied: LeadApplied[] = [];
    const skipped: LeadNote[] = [];
    const refused: LeadNote[] = [];
    const report = ignored.length ? leadWords('lead_ignored', { detail: ignored.join(', ') }) : null;
    const title = (id: string) => (db.prepare('SELECT title FROM tasks WHERE id=?').get(id) as { title: string } | undefined)?.title ?? id;

    for (const u of read.updates) {
      const before = getTask(db, u.id);
      if (!before || before.project_id !== projectId) { skipped.push({ id: u.id.slice(0, 60), ...leadWords('lead_skip_unknown', { detail: u.id.slice(0, 60) }) }); continue; }
      if (before.stage === 'merged' || before.stage === 'dropped') { skipped.push({ id: u.id, ...leadWords('lead_skip_closed', { detail: `${u.id} is ${before.stage}` }) }); continue; }

      // The deps first: a refusal is written down, and the rest of the update goes on without them.
      let deps: string[] | undefined = u.deps;
      let refusal: LeadText | null = null;
      if (deps) {
        const missing = deps.find((d) => d !== u.id && getTask(db, d)?.project_id !== projectId);
        if (missing !== undefined) refusal = leadWords('lead_deps_unknown', { detail: missing.slice(0, 60) });
        else {
          const circle = depCircle(db, u.id, deps);
          if (circle.length) refusal = leadWords('lead_deps_circle', { circle, circleTitles: circle.slice(0, -1).map(title) });
        }
        if (refusal) { refused.push({ id: u.id, ...refusal }); deps = undefined; }
      }

      const changed: Settable[] = [];
      const sets: Record<string, unknown> = {};
      const priority = u.priority ?? before.priority as Priority;
      if (u.priority !== undefined && u.priority !== before.priority) changed.push('priority');
      if (u.model_tier !== undefined && u.model_tier !== before.model_tier) { changed.push('model_tier'); sets.model_tier = u.model_tier; }
      if (u.effort !== undefined && u.effort !== before.effort) { changed.push('effort'); sets.effort = u.effort; }
      if (u.allow_test_edits !== undefined && u.allow_test_edits !== (before.allow_test_edits === 1)) { changed.push('allow_test_edits'); sets.allow_test_edits = u.allow_test_edits ? 1 : 0; }
      if (changed.includes('priority') || u.priority_reason !== undefined) {
        const why = leadWords('lead_priority', { priority, detail: u.priority_reason ?? u.why });
        if (u.priority_reason !== undefined && why.tech !== before.priority_reason_tech) changed.push('priority_reason');
        if (changed.includes('priority') || changed.includes('priority_reason')) {
          Object.assign(sets, { priority, priority_reason_code: why.code, priority_reason_tech: why.tech, priority_reason_plain: why.plain, priority_reason_plain_by: 'template' });
        }
      }
      const was = depsOf(db, u.id);
      if (deps && deps.join('\n') !== was.join('\n')) changed.push('deps');
      if (!changed.length) continue;

      const now = ctx.now();
      sets.updated_at = now;
      const cols = Object.keys(sets);
      db.prepare(`UPDATE tasks SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=?`).run(...cols.map((c) => sets[c] as string | number), u.id);
      if (changed.includes('deps') && deps) {
        db.prepare('DELETE FROM task_deps WHERE task_id=?').run(u.id);
        for (const d of deps) db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(u.id, d);
      }

      const kind = changed.includes('priority') ? 'priority' : 'moved';
      const text = kind === 'priority'
        ? leadWords('lead_priority', { priority, detail: u.priority_reason ?? u.why })
        : leadWords('lead_moved', { fields: changed, detail: u.why });
      db.prepare(`INSERT INTO events (id, at, project_id, task_id, actor_kind, actor_id, kind, text_code, text_tech, text_plain, text_plain_by, data)
        VALUES (?,?,?,?,?,?,?,?,?,?,'template',?)`)
        .run(randomUUID(), now, projectId, u.id, by.personId ? 'person' : 'system', by.personId ?? null, kind, text.code, text.tech, text.plain,
          JSON.stringify({ fields: changed, why: u.why, ...(changed.includes('deps') ? { deps } : {}), ...(refusal ? { refused: refusal } : {}), ignored }));
      const changeId = record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: u.id, before: { ...before, deps: was }, after: snapshot(db, getTask(db, u.id)!) });
      applied.push({ id: u.id, changeId, kind, fields: changed, text, refused: refusal });
    }
    if (applied.length) { ob.add('tasks', project.key); ob.add('events', project.key); }
    return { ok: true, applied, skipped, refused, ignored, report };
  });
}
