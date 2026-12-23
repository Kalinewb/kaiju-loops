import type { DatabaseSync } from 'node:sqlite';

// Schema version 16: an ask to look around covers the people who work in the loop when it is made. `loops.asked_people` is the
// JSON list of their ids; NULL means there is no ask. A checking loop that looks when asked and holds an ask at the upgrade
// gets the people who work in it now, who are the ones that were still asked until now. No other loop reads an ask, so none
// gets a list.
//
// The rule is written out as literals: a migration must never change after release, so it shares no code.
export const SQL = `
ALTER TABLE loops ADD COLUMN asked_people TEXT CHECK (asked_people IS NULL OR json_valid(asked_people));

UPDATE loops SET asked_people = (SELECT json_group_array(p.id) FROM people p WHERE p.loop_id = loops.id AND p.working = 1)
WHERE asked_at IS NOT NULL AND job = 'check' AND wakes = 'on_ask';
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
