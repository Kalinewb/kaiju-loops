// What the owner wrote about a person, sent with that person's jobs (shared/runner-api.ts, `instructions`).
import type { DatabaseSync } from 'node:sqlite';

/**
 * The person's full instructions, trimmed. When those are blank, their job line: the guided form shows only that field.
 * Undefined when both are blank, or there is no such person.
 */
export function personInstructions(db: DatabaseSync, personId: string | null | undefined): string | undefined {
  if (!personId) return undefined;
  const person = db.prepare('SELECT instructions, job_line FROM people WHERE id=?').get(personId) as { instructions: string; job_line: string } | undefined;
  return person?.instructions.trim() || person?.job_line.trim() || undefined;
}
