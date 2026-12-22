import type { DatabaseSync } from 'node:sqlite';

// Schema version 13: a person's loop is a loop of their own project, and an attempt's loop is a loop of its task's
// project. The foreign key on `loop_id` (010-loop-identity.ts) only asks that the loop exists, so one wrong id would make
// a person work for another project, or show one project's work in another. Rows that already point at another
// project's loop get `loop_id` NULL, which means the Build loop. No row is removed and no other column changes.
//
// The triggers refuse such a `loop_id` on an insert, and on an update of `loop_id`, of a person's `project_id` or of an
// attempt's `task_id`. NULL is always allowed, so removing a loop (ON DELETE SET NULL) works as before. An id that no loop
// has is left to the foreign key. No code changes the project of a loop or of a task, so the triggers do not watch for
// that; code that starts to has to check the people and attempts that point there.
//
// WARNING for whoever rebuilds `people`, `attempts` or `loops` later: make these triggers again. Dropping a table drops
// its own triggers. The others name `loops` or `tasks`, and renaming a table fails while a trigger names one that is not
// there, so whoever rebuilds `loops` or `tasks` through a rename has to drop them first and make them again.

const PERSON_ELSEWHERE = `NEW.loop_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM loops WHERE loops.id = NEW.loop_id AND loops.project_id <> NEW.project_id)`;
const ATTEMPT_ELSEWHERE = `NEW.loop_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM loops JOIN tasks ON tasks.id = NEW.task_id WHERE loops.id = NEW.loop_id AND loops.project_id <> tasks.project_id)`;

const trigger = (name: string, event: string, when: string, message: string) => `
CREATE TRIGGER ${name} BEFORE ${event} WHEN ${when}
BEGIN
  SELECT RAISE(ABORT, '${message}');
END;
`;

export const SQL = `
UPDATE people SET loop_id = NULL
  WHERE EXISTS (SELECT 1 FROM loops WHERE loops.id = people.loop_id AND loops.project_id <> people.project_id);
UPDATE attempts SET loop_id = NULL
  WHERE EXISTS (SELECT 1 FROM loops JOIN tasks ON tasks.id = attempts.task_id WHERE loops.id = attempts.loop_id AND loops.project_id <> tasks.project_id);
${trigger('people_loop_insert', 'INSERT ON people', PERSON_ELSEWHERE, 'person: loop of another project')}
${trigger('people_loop_update', 'UPDATE OF loop_id, project_id ON people', PERSON_ELSEWHERE, 'person: loop of another project')}
${trigger('attempts_loop_insert', 'INSERT ON attempts', ATTEMPT_ELSEWHERE, 'attempt: loop of another project')}
${trigger('attempts_loop_update', 'UPDATE OF loop_id, task_id ON attempts', ATTEMPT_ELSEWHERE, 'attempt: loop of another project')}
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
