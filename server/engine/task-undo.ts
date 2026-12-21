// The one Undo for the tasks table. Three kinds of line are recorded with table 'tasks':
//   - "Move to the top" records only the pin ({ queue_pin }), so a newer change to anything else does not stop its Undo;
//   - the product manager's and the lead's changes record the whole task row, and the lead's also record what the task
//     waits for (`deps`, the task ids of task_deps). Undo puts every recorded column back, and those deps with them;
//   - a task that was made records no "before". Taking that back would remove the task, so it is refused.
// After a whole-row Undo the task's stage and its one open phase must agree: every wait has a cause.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { PhaseSpec } from '../../shared/flow.ts';
import { registerUndoable } from '../changes.ts';
import type { Row } from '../changes.ts';
import { HttpError } from '../http/errors.ts';
import { WAITING_PM, readPin, writePin } from '../routes/plan.ts';
import { setPhase } from './apply.ts';

const WAS_MADE = 'This task was made by that change, so taking the change back would remove the task and everything it holds. It was left as it is. Nothing was changed.';
const CANNOT_RESTORE = 'This cannot be put back, because newer work has taken its place. Nothing was changed.';
const WOULD_CIRCLE = 'Putting back what this task waited for would make tasks wait for each other in a circle, so it was left as it is. Nothing was changed.';

/** A queued task waits for its turn; the same wait the engine opens when a task becomes ready. */
const WAITING_START: PhaseSpec = { phase: 'waiting_start', cause: { code: 'waiting_start', params: {} } };

/** Is this recorded row the pin and nothing else? */
const isPin = (row: Row | null | undefined): row is Row => !!row && Object.keys(row).length === 1 && 'queue_pin' in row;

const depsOf = (db: DatabaseSync, id: string): string[] =>
  (db.prepare('SELECT dep_id FROM task_deps WHERE task_id=? ORDER BY dep_id').all(id) as { dep_id: string }[]).map((r) => r.dep_id);

/** The whole task row, with what it waits for when the recorded row has that too. */
function readFull(db: DatabaseSync, id: string, withDeps: boolean): Row | null {
  const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Row | undefined;
  if (!task) return null;
  return withDeps ? { ...task, deps: depsOf(db, id) } : { ...task };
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

function writeFull(db: DatabaseSync, id: string, row: Row): void {
  const now = Date.now();
  const current = db.prepare('SELECT project_id, stage FROM tasks WHERE id=?').get(id) as { project_id: string; stage: string } | undefined;
  if (!current) throw new HttpError(409, CANNOT_RESTORE);
  const deps = row.deps;
  if (deps !== undefined && (!Array.isArray(deps) || !deps.every((d) => typeof d === 'string'))) throw new HttpError(409, CANNOT_RESTORE);
  // Another task may have started to wait for this one since: putting the old deps back must not close a circle.
  if (deps && deps.some((d) => waitsFor(db, d, id))) throw new HttpError(409, WOULD_CIRCLE);

  const known = new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name));
  const names = Object.keys(row).filter((k) => k !== 'id' && k !== 'deps' && known.has(k));
  try {
    db.prepare(`UPDATE tasks SET ${names.map((n) => `${n}=?`).join(', ')} WHERE id=?`).run(...names.map((n) => row[n] as SQLInputValue), id);
    if (deps) {
      db.prepare('DELETE FROM task_deps WHERE task_id=?').run(id);
      for (const d of deps) db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(id, d);
    }
  } catch { throw new HttpError(409, CANNOT_RESTORE); }

  // When the stage did not change, its phase is already the right one (a held or running task keeps its own).
  const stage = String(row.stage ?? current.stage);
  if (stage !== current.stage) {
    const spec = stage === 'triage' ? WAITING_PM : stage === 'ready' ? WAITING_START : null;
    setPhase(db, { id, project_id: current.project_id }, spec, now);
  }
  // The question that asked the owner to choose for a task that was too big goes when the task is no longer held.
  if (stage !== 'held') {
    db.prepare("UPDATE questions SET state='dismissed', answered_at=? WHERE task_id=? AND kind='question' AND state='open' AND body_code='triage_too_big_question'")
      .run(now, id);
  }
}

registerUndoable('tasks', {
  topic: 'tasks',
  read: (db, id, recorded) => (recorded && !isPin(recorded) ? readFull(db, id, 'deps' in recorded) : readPin(db, id)),
  write(db, id, row) {
    if (row === null) throw new HttpError(409, WAS_MADE);
    if (isPin(row)) writePin(db, id, row);
    else writeFull(db, id, row);
  },
});
