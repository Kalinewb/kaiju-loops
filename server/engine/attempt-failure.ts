// What one failed attempt has to say for itself, read from the rows: the stored technical text, the end of the failing
// command's output, the broken change rules and the reviewer's blocking findings. The next engineer (payload.ts), the
// product manager's split (roles/split.ts) and the question when a task cannot be split (split.ts) read it here. It is a
// file of its own because apply.ts imports roles/split.ts, so that file cannot import payload.ts.
import type { DatabaseSync } from 'node:sqlite';
import { byImportance } from '../../shared/guard.ts';
import type { ChecksResult } from '../../shared/runner-api.ts';

/** How many characters the broken rules of one failure may take before the later ones go without their lost lines. */
const BLOCKS_CHARS = 10_000;
/** The most of the technical text that the short form keeps when the whole failure does not fit. */
const SHORT_HEAD_CHARS = 200;

export interface FailedAttempt { id: string; outcome: string | null; fail_tech: string; review_verdict: string | null }

/**
 * The parts of one attempt's failure, the technical text first. `rules` says that broken change rules are among them, and
 * `rule` names the one that matters most (shared/guard.ts `byImportance`). A job result or a verdict that cannot be read
 * counts as none.
 */
export function attemptFailure(db: DatabaseSync, a: FailedAttempt): { parts: string[]; rules: boolean; rule?: string } {
  const parts = [a.fail_tech];
  // A change the merge sent back had passed its checks: what failed since is in the merge job's result.
  const job = db.prepare('SELECT result FROM jobs WHERE attempt_id=? AND kind=? AND result IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(a.id, a.outcome === 'conflict' ? 'merge' : 'checks') as { result: string } | undefined;
  let result: Partial<ChecksResult> | undefined;
  try { const parsed = job ? JSON.parse(job.result) as unknown : undefined; if (parsed && typeof parsed === 'object') result = parsed as Partial<ChecksResult>; } catch { /* an unreadable result counts as none */ }
  const tail = result?.failed?.output_tail;
  if (typeof tail === 'string' && tail) parts.push(`Output of the failing command (end):\n${tail.slice(-2000)}`);
  const blocks = (Array.isArray(result?.blocks) ? result.blocks as unknown[] : []).filter((b): b is { tech: string } => !!b && typeof b === 'object' && typeof (b as { tech?: unknown }).tech === 'string');
  if (blocks.length) {
    parts.push('The change broke these rules, so no check was run. Put back every line that is listed as lost, and undo the rest:');
    // Every block is named. When they do not all fit, the later ones go without their lost lines.
    let room = BLOCKS_CHARS;
    for (const { tech } of blocks) {
      const text = tech.length <= room ? tech : tech.split('\n')[0];
      room -= text.length;
      parts.push(`- ${text}`);
    }
    if (typeof result?.detail === 'string' && result.detail) parts.push(result.detail);
  }
  if (a.review_verdict) {
    let found: unknown[] = [];
    try {
      const v = JSON.parse(a.review_verdict) as { findings?: unknown } | null;
      if (Array.isArray(v?.findings)) found = v.findings;
    } catch { /* an unreadable verdict counts as none */ }
    for (const f of found as ({ severity?: unknown; text?: unknown } | null)[]) {
      if (f?.severity === 'blocking' && typeof f.text === 'string') parts.push(`Reviewer: ${f.text}`);
    }
  }
  const named = (blocks as { rule?: unknown }[]).filter((b): b is { rule: string } => typeof b.rule === 'string');
  return { parts, rules: blocks.length > 0, rule: byImportance(named)[0]?.rule };
}

/**
 * The failure in at most `limit` characters. One that fits is given whole. Otherwise the technical text, which quotes the
 * failing command, is cut short, and of what follows it the end is kept, since that is where the output says what went wrong.
 */
export function shortFailure(parts: string[], limit: number): string {
  const full = parts.join('\n');
  if (full.length <= limit) return full;
  const [tech, ...rest] = parts;
  const headChars = Math.min(SHORT_HEAD_CHARS, limit);
  const head = tech.length > headChars ? `${tech.slice(0, headChars - 1)}…` : tech;
  if (!rest.length) return head;
  const after = rest.join('\n');
  const room = limit - head.length - 1;
  if (after.length <= room) return `${head}\n${after}`;
  return room > 1 ? `${head}\n…${after.slice(1 - room)}` : head;
}
