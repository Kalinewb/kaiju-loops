// The one Undo for the tasks table. Three kinds of line are recorded with table 'tasks':
//   - "Move to the top" records only the pin ({ queue_pin }), so a newer change to anything else does not stop its Undo;
//   - the product manager's and the lead's changes record the whole task row, and the lead's also record what the task
//     waits for (`deps`, the task ids of task_deps). Undo puts every recorded column back, and those deps with them.
//     When the product manager made a rule of the owner's feedback, the line also holds the lesson and the feedback's
//     outcome (`feedback`, `lesson`: ruleState in roles/pm.ts), and those go back too;
//   - a task that was made records no "before". Taking that back would remove the task, so it is refused.
// After a whole-row Undo the task's stage and its one open phase must agree: every wait has a cause. A task put back on
// hold also has its question back: the owner is asked again, so it is never held with nobody to choose.
// The screens that show questions listen to the topic of the tasks as well as their own (web QUESTION_TOPICS), so the
// one topic of this table, 'tasks', tells them.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { PhaseSpec } from '../../shared/flow.ts';
import { registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { refusal } from '../http/refusal.ts';
import { insertEvent } from './system-event.ts';
import { WAITING_PM } from './waiting.ts';
import { readPin, writePin } from './pin.ts';
import { setPhase } from './apply.ts';
import { words } from '../../shared/words.ts';
import { putRuleState, ruleState, triageWords } from './roles/pm.ts';

/** A queued task waits for its turn; the same wait the engine opens when a task becomes ready. */
const WAITING_START: PhaseSpec = { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } };

/** Is this recorded row the pin and nothing else? */
const isPin = (row: Row | null | undefined): row is Row => !!row && Object.keys(row).length === 1 && 'queue_pin' in row;

const depsOf = (db: DatabaseSync, id: string): string[] =>
  (db.prepare('SELECT dep_id FROM task_deps WHERE task_id=? ORDER BY dep_id').all(id) as { dep_id: string }[]).map((r) => r.dep_id);

/** The feedback a recorded row made a rule of, or undid that of; undefined for every other line. */
const ruledFeedback = (row: Row): string | undefined => (row.feedback as { id?: string } | undefined)?.id;

/** The whole task row, with what it waits for and with its rule, each when the recorded row has that too. */
function readFull(db: DatabaseSync, id: string, recorded: Row): Row | null {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Row | undefined;
  if (!task) return null;
  const feedbackId = ruledFeedback(recorded);
  return { ...task, ...('deps' in recorded ? { deps: depsOf(db, id) } : {}), ...(feedbackId ? ruleState(db, feedbackId) : {}) };
}

/** Does `from` wait, directly or through other tasks, for `target`? */
function waitsFor(db: DatabaseSync, from: string, target: string): boolean {
  const next = db.prepare('SELECT dep_id FROM task_deps WHERE task_id=?');
  const seen = new Set<string>();
  const todo = [from];
  for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const { dep_id } of next.all(id) as { dep_id: string }[]) todo.push(dep_id);
  }
  return false;
}

/** What the product manager recorded when it set the task aside as too big: the limit it was held to, from its latest move. */
function tooBigLimit(db: DatabaseSync, id: string): string | null {
  const e = db.prepare("SELECT data FROM events WHERE task_id=? AND kind='moved' AND text_code IS NOT 'task_undone' ORDER BY at DESC, rowid DESC LIMIT 1").get(id) as { data: string } | undefined;
  try {
    const big = (JSON.parse(e?.data ?? 'null') as { too_big?: { limit?: unknown } } | null)?.too_big;
    return typeof big?.limit === 'string' && big.limit ? big.limit : null;
  } catch { return null; }
}

/**
 * The task is on hold again (an Undo of an Undo): it gets the wait it had, with the cause the product manager wrote, and
 * the owner's question again when it was held for being too big. Never more than one open phase or one open question.
 */
function holdAgain(db: DatabaseSync, id: string, projectId: string, row: Row, now: number): void {
  setPhase(db, { id, project_id: projectId }, null, now);
  const cause = db.prepare("SELECT cause_code, cause_tech, cause_plain, cause_plain_by FROM phases WHERE task_id=? AND phase='held' ORDER BY started_at DESC, rowid DESC LIMIT 1")
    .get(id) as { cause_code: string | null; cause_tech: string | null; cause_plain: string | null; cause_plain_by: string | null } | undefined;
  const limit = tooBigLimit(db, id);
  const size = typeof row.size === 'string' ? row.size : '';
  const tooBig = cause ? cause.cause_code === 'triage_too_big' : limit !== null;
  const wording = cause?.cause_plain
    ? { code: cause.cause_code, tech: cause.cause_tech, plain: cause.cause_plain, by: cause.cause_plain_by ?? 'template' }
    : tooBig
      ? { ...triageWords('triage_too_big', { size: size as 'S', limit: limit ?? 'what the project takes', detail: 'put back by Undo' }), by: 'template' }
      : { ...words('held'), by: 'template' };
  db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES (?,?,?,'held',?,?,?,?,?)")
    .run(randomUUID(), id, projectId, wording.code, wording.tech, wording.plain, wording.by, now);
  if (!tooBig) return;
  // One open question per task: any that is still open is closed before the new one is written.
  db.prepare("UPDATE questions SET state='dismissed', answered_at=? WHERE task_id=? AND kind='question' AND state='open' AND body_code='triage_too_big_question'").run(now, id);
  const q = triageWords('triage_too_big_question', { size: size as 'S', limit: limit ?? 'what the project takes' });
  db.prepare('INSERT INTO questions (id, project_id, task_id, kind, blocks_text, body_code, body_tech, body_plain, body_plain_by, choices, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(), projectId, id, 'question', 'This task stands still until you choose.', q.code, q.tech, q.plain, 'template',
      JSON.stringify([{ label: 'Build it anyway', action: 'retry', primary: true }, { label: 'Drop this task', action: 'drop' }]), now);
}

const canonical = (v: unknown): string => (v === null || typeof v !== 'object' ? JSON.stringify(v) ?? 'null'
  : Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Row)[k])}`).join(',')}}`);

/** The change being undone: the open whole-row line of this task whose result is what the task is now. */
function changeBeingUndone(db: DatabaseSync, id: string): string {
  const lines = db.prepare("SELECT id, after FROM changes WHERE table_name='tasks' AND row_id=? AND undone_by IS NULL AND after IS NOT NULL ORDER BY at DESC, rowid DESC")
    .all(id) as { id: string; after: string }[];
  for (const l of lines) {
    const after = JSON.parse(l.after) as Row;
    if (isPin(after)) continue;
    const now = readFull(db, id, after);
    if (now && canonical(now) === canonical(after)) return l.id;
  }
  return 'unknown';
}

function writeFull(db: DatabaseSync, id: string, row: Row): void {
  const now = Date.now();
  const current = db.prepare('SELECT project_id, stage FROM tasks WHERE id=?').get(id) as { project_id: string; stage: string } | undefined;
  if (!current) throw refusal(409, 'restore_newer_work');
  const deps = row.deps;
  if (deps !== undefined && (!Array.isArray(deps) || !deps.every((d) => typeof d === 'string'))) throw refusal(409, 'restore_newer_work');
  // Another task may have started to wait for this one since: putting the old deps back must not close a circle.
  if (deps && deps.some((d) => waitsFor(db, d, id))) throw refusal(409, 'restore_circle');

  const known = new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
  const names = Object.keys(row).filter((k) => k !== 'id' && k !== 'deps' && known.has(k));
  const change = changeBeingUndone(db, id);
  try {
    db.prepare(`UPDATE tasks SET ${names.map((n) => `${n}=?`).join(', ')} WHERE id=?`).run(...names.map((n) => row[n] as SQLInputValue), id);
    if (deps) {
      db.prepare('DELETE FROM task_deps WHERE task_id=?').run(id);
      for (const d of deps) db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(id, d);
    }
    if (ruledFeedback(row)) putRuleState(db, row as unknown as ReturnType<typeof ruleState>);
  } catch { throw refusal(409, 'restore_newer_work'); }

  // When the stage did not change, its phase is already the right one (a held or running task keeps its own).
  const stage = String(row.stage ?? current.stage);
  if (stage !== current.stage) {
    const spec = stage === 'triage' ? WAITING_PM : stage === 'ready' ? WAITING_START : null;
    if (stage === 'held') holdAgain(db, id, current.project_id, row, now);
    else setPhase(db, { id, project_id: current.project_id }, spec, now);
  }
  // The task's story says what happened: one line, also for the Undo of an Undo.
  const text = words('task_undone', { from: current.stage, to: stage, change });
  insertEvent(db, { at: now, projectId: current.project_id, taskId: id, actorKind: 'owner', actorId: null, kind: 'moved', text, plainBy: 'template', data: { from: current.stage, to: stage, change } });
  // The question that asked the owner to choose for a task that was too big goes when the task is no longer held.
  if (stage !== 'held') {
    db.prepare("UPDATE questions SET state='dismissed', answered_at=? WHERE task_id=? AND kind='question' AND state='open' AND body_code='triage_too_big_question'")
      .run(now, id);
  }
}

registerUndoable('tasks', {
  topic: 'tasks',
  read: (db, id, recorded) => (recorded && !isPin(recorded) ? readFull(db, id, recorded) : readPin(db, id)),
  write(db, id, row) {
    if (row === null) throw refusal(409, 'undo_task_was_made');
    if (isPin(row)) writePin(db, id, row);
    else writeFull(db, id, row);
  },
});
