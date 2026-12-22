// What the owner wrote about a person, sent with that person's jobs (shared/runner-api.ts, `instructions`).
import type { DatabaseSync } from 'node:sqlite';
import { PERSON_TEMPLATES } from '../../shared/presets.ts';

/**
 * What the person is told, from their job line ("What should this person do?") and full instructions, both trimmed.
 * When one is blank, the other. When both have text, the full instructions, with the job line and a blank line before them
 * if the owner changed it: a line that is the ready-made one for the template, or that the instructions already
 * contain, is not added. Undefined when both are blank, or there is no such person.
 */
export function personInstructions(db: DatabaseSync, personId: string | null | undefined): string | undefined {
  if (!personId) return undefined;
  const person = db.prepare('SELECT template, instructions, job_line FROM people WHERE id=?').get(personId) as
    { template: string; instructions: string; job_line: string } | undefined;
  if (!person) return undefined;
  const full = person.instructions.trim();
  const line = person.job_line.trim();
  if (!full || !line) return full || line || undefined;
  const readyMade = Object.hasOwn(PERSON_TEMPLATES, person.template) && PERSON_TEMPLATES[person.template]!.job_line === line;
  return readyMade || full.includes(line) ? full : `${line}\n\n${full}`;
}
