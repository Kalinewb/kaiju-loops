import type { DatabaseSync } from 'node:sqlite';

// Schema version 14: people have no schedule of their own; the loop decides when work happens (docs/PRODUCT.md, "Projects and
// loops"). Everyone who looked around on a schedule moves into a checking loop: those who may read or add tasks, other than
// engineers, the reviewer, the lead and the product manager, resting people too. They are the people of the Build loop, and of
// any other loop that does not check, since those looked only while the Build loop ran. People of one project with the same
// rule share a loop, named after when it wakes. 'always' becomes 'on_ask', because such a person was never woken by
// themselves; a rule that counts gets the number that was in force (5 merges, 10 minutes, when none was stored).
//
// The new loops take the Build loop's state, goal, share of the week and start time, and keep nothing back (reserve_pct 0).
// A check has nothing to finish, so a stopping Build loop gives a stopped one. `of_team` marks them: they are part of the
// team a preset gives, beside the Build loop. No person is added or removed and no id changes. `people.runs` and `runs_arg`
// stay in the table; for the people who moved nothing reads them as a schedule any more.
//
// `loops` is NOT rebuilt: dropping it would empty people.loop_id and attempts.loop_id (see 010-loop-identity.ts). The column
// is added. The rule is written out as literals: a migration must never change after release, so it shares no code.
export const SQL = `
ALTER TABLE loops ADD COLUMN of_team INTEGER NOT NULL DEFAULT 0 CHECK (of_team IN (0,1));

CREATE TEMP TABLE looker AS
SELECT p.id AS person_id, p.project_id,
  CASE WHEN p.runs = 'always' THEN 'on_ask' ELSE p.runs END AS wakes,
  CASE p.runs WHEN 'every_n_merges' THEN CASE WHEN p.runs_arg >= 1 THEN p.runs_arg ELSE 5 END
              WHEN 'every_minutes' THEN CASE WHEN p.runs_arg >= 1 THEN p.runs_arg ELSE 10 END END AS wakes_arg,
  p.sort AS person_sort
FROM people p
WHERE p.may IN ('read','tasks') AND p.template NOT IN ('engineer','reviewer','lead','product-manager','pm')
  AND EXISTS (SELECT 1 FROM loops b WHERE b.id = p.project_id)
  AND NOT EXISTS (SELECT 1 FROM loops c WHERE c.id = p.loop_id AND c.job = 'check');

CREATE TEMP TABLE team_loop AS
SELECT lower(hex(randomblob(16))) AS id, project_id, wakes, wakes_arg,
  row_number() OVER (PARTITION BY project_id ORDER BY min(person_sort), wakes, wakes_arg) AS place
FROM looker GROUP BY project_id, wakes, wakes_arg;

INSERT INTO loops (id, project_id, name, job, wakes, wakes_arg, of_team, reserve_pct, sort, state, goal, week_share, started_at,
  state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by)
SELECT t.id, t.project_id,
  CASE t.wakes
    WHEN 'every_change' THEN 'Checks on every change'
    WHEN 'every_n_merges' THEN CASE WHEN t.wakes_arg = 1 THEN 'Checks after every merge' ELSE 'Checks every ' || t.wakes_arg || ' merges' END
    WHEN 'every_minutes' THEN CASE WHEN t.wakes_arg = 1 THEN 'Checks every minute' ELSE 'Checks every ' || t.wakes_arg || ' minutes' END
    WHEN 'daily' THEN 'Daily checks'
    WHEN 'queue_low' THEN 'Checks when work runs low'
    WHEN 'ideas_low' THEN 'Checks when ideas run low'
    ELSE 'Checks when you ask'
  END,
  'check', t.wakes, t.wakes_arg, 1, 0,
  t.place + (SELECT coalesce(max(x.sort), 0) FROM loops x WHERE x.project_id = t.project_id),
  CASE WHEN b.state = 'stopping' THEN 'stopped' ELSE b.state END, b.goal, b.week_share, b.started_at,
  CASE WHEN b.state = 'stopping' AND b.state_reason_code IS NOT 'loop_finished' THEN 'loop_stopped_owner' ELSE b.state_reason_code END,
  CASE WHEN b.state = 'stopping' AND b.state_reason_code IS NOT 'loop_finished' THEN 'stopped by the owner' ELSE b.state_reason_tech END,
  CASE WHEN b.state = 'stopping' AND b.state_reason_code IS NOT 'loop_finished' THEN 'Stopped by you. Start it when you want it to go on.' ELSE b.state_reason_plain END,
  CASE WHEN b.state = 'stopping' AND b.state_reason_code IS NOT 'loop_finished' THEN 'template' ELSE b.state_reason_plain_by END
FROM team_loop t JOIN loops b ON b.id = t.project_id;

UPDATE people SET loop_id = (SELECT t.id FROM looker r JOIN team_loop t
    ON t.project_id = r.project_id AND t.wakes = r.wakes AND t.wakes_arg IS r.wakes_arg WHERE r.person_id = people.id)
WHERE id IN (SELECT person_id FROM looker);

DROP TABLE team_loop;
DROP TABLE looker;
`;

export function up(db: DatabaseSync): void {
  db.exec(SQL);
}
