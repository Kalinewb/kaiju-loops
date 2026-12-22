// A review that passes may still name things worth doing later ("follow up" findings). Each becomes a new task in
// triage, for the product manager to shape, so that the finding is not lost with the attempt's verdict
// (docs/ARCHITECTURE.md section 5, review -> merging). One defect makes one task.
import type { DatabaseSync } from 'node:sqlite';
import type { ReviewVerdict } from '../../shared/runner-api.ts';
import { record } from '../changes.ts';
import { WAITING_PM } from './waiting.ts';
import { setPhase } from './apply.ts';
import { first } from './cut.ts';

/** The most tasks one review makes. */
export const FOLLOW_UP_CAP = 5;
const TITLE_MAX = 80;

/** The first sentence of a finding. Over 80 characters it is cut at a word and ends in '…'; with no word break, at 80. */
export function followUpTitle(text: string): string {
  const flat = text.trim().replace(/\s+/g, ' ');
  const end = flat.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? flat : flat.slice(0, end + 1);
  if (first(sentence, TITLE_MAX) === sentence) return sentence;
  const space = first(sentence, TITLE_MAX - 1).lastIndexOf(' ');
  if (space > 0) {
    const cut = sentence.slice(0, space).replace(/[\s.,;:!?\-–—]+$/u, '');
    if (cut) return `${cut}…`;
  }
  return first(sentence, TITLE_MAX).trimEnd();
}

/**
 * Makes the follow-up tasks of a passing review and returns their ids. Call inside the transaction that moves the
 * reviewed task on. A blocked review makes none: the task goes round again and its later passing review does.
 */
export function createFollowUpTasks(db: DatabaseSync, task: { id: string; project_id: string }, verdict: ReviewVerdict, now: number): string[] {
  if (!verdict.pass) return [];
  const project = db.prepare('SELECT key FROM projects WHERE id=?').get(task.project_id) as { key: string } | undefined;
  if (!project) return [];
  const same = db.prepare("SELECT 1 FROM tasks WHERE project_id=? AND stage<>'dropped' AND (lower(trim(title))=? OR lower(trim(body))=?) LIMIT 1");
  const created: string[] = [];
  for (const f of verdict.findings) {
    if (created.length >= FOLLOW_UP_CAP) break;
    if (f.severity !== 'follow_up') continue;
    const text = f.text.trim();
    if (!text) continue;
    const body = f.path ? `${text}\n\nWhere: ${f.path}` : text;
    const key = text.toLowerCase();
    if (same.get(task.project_id, key, key) || same.get(task.project_id, body.trim().toLowerCase(), body.trim().toLowerCase())) continue;
    const { seq } = db.prepare('SELECT coalesce(max(seq), 0) + 1 AS seq FROM tasks WHERE project_id=?').get(task.project_id) as { seq: number };
    const id = `${project.key}-${seq}`;
    db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, kind, source, source_ref, stage, stage_since, created_at, updated_at) VALUES (?,?,?,?,?,'chore','review',?,'triage',?,?,?)")
      .run(id, task.project_id, seq, followUpTitle(text), body, task.id, now, now, now);
    setPhase(db, { id, project_id: task.project_id }, WAITING_PM, now);
    const row = db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Record<string, unknown>;
    record(db, { actor: 'system', via: 'engine', table: 'tasks', rowId: id, before: null, after: row });
    created.push(id);
  }
  return created;
}
