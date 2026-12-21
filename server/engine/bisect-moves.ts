// The input of a bisect: the moves a project's main line made between its last green commit and its red one, built from
// the merge records of its tasks. The runner's bisect takes exactly this list. Merges no task made (a release, an
// earlier revert) are not in the tasks table, so they do not appear here; the runner's chain check names them itself.
import type { DatabaseSync } from 'node:sqlite';

/** Same three fields as the runner's `MergedTask`; the server never imports runner code. */
export interface BisectMove {
  taskId: string | null;
  from: string;
  sha: string;
}

interface Row { id: string; merged_sha: string }

export function bisectMoves(db: DatabaseSync, projectId: string, greenSha: string, redSha: string): BisectMove[] | null {
  const rows = db.prepare(
    `SELECT id, merged_sha FROM tasks
     WHERE project_id = ? AND stage = 'merged' AND merged_at IS NOT NULL AND merged_sha IS NOT NULL
     ORDER BY merged_at, seq`,
  ).all(projectId) as unknown as Row[];

  // A move is a run of neighbouring tasks that share one merged_sha.
  const moves: { sha: string; ids: string[] }[] = [];
  for (const r of rows) {
    const last = moves[moves.length - 1];
    if (last && last.sha === r.merged_sha) last.ids.push(r.id);
    else moves.push({ sha: r.merged_sha, ids: [r.id] });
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
