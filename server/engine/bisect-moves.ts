// The input of a bisect: the moves a project's main line made between its last green commit and its red one, built from
// the merge records of its tasks. The runner's bisect takes exactly this list. Merges no task made (a release) are not in
// the tasks table, so they do not appear here; the runner's chain check names them itself.
//
// A revert clears the culprit's merged_at and merged_sha, so the project's 'reverted' task events keep both moves: the
// task's original merge (data.merged_sha, placed by data.merged_at) and the revert commit (data.revert_sha, placed by
// data.placed_at, else by the event's own time, with no task; placed_at is there when the revert was found later than it
// was pushed). Without them a later bisect, whose range spans a revert or whose green commit is the
// revert commit, would find no chain.
import type { DatabaseSync } from 'node:sqlite';

/** Same three fields as the runner's `MergedTask`; the server never imports runner code. */
export interface BisectMove {
  taskId: string | null;
  from: string;
  sha: string;
}

interface Row { id: string; merged_sha: string; merged_at: number }
interface EventRow { at: number; task_id: string | null; data: string }
/** One thing the main line did: a commit, the task it belongs to (null for a revert), and when. */
interface Step { at: number; sha: string; id: string | null }

function parse(data: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(data);
    return typeof v === 'object' && v !== null ? v as Record<string, unknown> : {};
  } catch { return {}; }
}
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function bisectMoves(db: DatabaseSync, projectId: string, greenSha: string, redSha: string): BisectMove[] | null {
  const rows = db.prepare(
    `SELECT id, merged_sha, merged_at FROM tasks
     WHERE project_id = ? AND stage = 'merged' AND merged_at IS NOT NULL AND merged_sha IS NOT NULL
     ORDER BY merged_at, seq`,
  ).all(projectId) as unknown as Row[];
  const steps: Step[] = rows.map((r) => ({ at: r.merged_at, sha: r.merged_sha, id: r.id }));

  // Reverts. The task's own event holds its original move and the revert commit; the project's own event (no task) holds
  // the revert commit again, which also covers a revert whose culprit is no task of ours. Each revert commit counts once.
  const events = db.prepare("SELECT at, task_id, data FROM events WHERE project_id = ? AND kind = 'reverted' ORDER BY at, rowid")
    .all(projectId) as unknown as EventRow[];
  const reverts = new Set<string>();
  for (const e of events) {
    const d = parse(e.data);
    const mergedSha = text(d.merged_sha);
    const mergedAt = typeof d.merged_at === 'number' ? d.merged_at : null;
    // An event written before merged_at was kept cannot place the original move: it adds only its revert commit.
    if (e.task_id !== null && mergedSha !== null && mergedAt !== null) steps.push({ at: mergedAt, sha: mergedSha, id: e.task_id });
    const revertSha = text(d.revert_sha);
    const revertedAt = typeof d.placed_at === 'number' ? d.placed_at : e.at;
    if (revertSha !== null && !reverts.has(revertSha)) { reverts.add(revertSha); steps.push({ at: revertedAt, sha: revertSha, id: null }); }
  }
  // Array.prototype.sort is stable: moves at the same time keep the order they were added in.
  steps.sort((a, b) => a.at - b.at);

  // A move is a run of neighbouring steps that share one sha.
  const moves: { sha: string; ids: (string | null)[] }[] = [];
  for (const s of steps) {
    const last = moves[moves.length - 1];
    if (last && last.sha === s.sha) { if (!last.ids.includes(s.id)) last.ids.push(s.id); }
    else moves.push({ sha: s.sha, ids: [s.id] });
  }

  const green = moves.findIndex((m) => m.sha === greenSha);
  let red = -1;
  for (let i = moves.length - 1; i >= 0; i--) if (moves[i]!.sha === redSha) { red = i; break; }
  if (green < 0 || red < 0 || red <= green) return null;

  const out: BisectMove[] = [];
  for (let i = green + 1; i <= red; i++) {
    const from = moves[i - 1]!.sha;
    for (const id of moves[i]!.ids) out.push({ taskId: id, from, sha: moves[i]!.sha });
  }
  return out;
}
