// byTemplate in server/engine/assign.ts, through chooseAssignee: with no stored rules the built-in defaults decide, each
// naming a template. A task keeps its own person only when that person is working and has the template; otherwise the first
// working person with the template, by sort order, takes it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

interface Person { id: string; template: string; working?: number; sort: number }

/** A ready task N-1 that has failed twice, so the default "failed twice" rule (template engineer) holds; no stored rules. */
function claimed(people: Person[], ownPerson: string | null) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['src/page.ts'] });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  for (const p of people) {
    s.db.prepare('INSERT INTO people (id, project_id, template, name, working, model_tier, sort) VALUES (?,?,?,?,?,?,?)')
      .run(p.id, 'p1', p.template, `Name of ${p.id}`, p.working ?? 1, 'standard', p.sort);
  }
  s.db.prepare("UPDATE tasks SET attempts_count=2, assignee_person_id=? WHERE id='N-1'").run(ownPerson);
  assert.ok(claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }), 'the task is claimed');
  return one<any>(s.db, "SELECT * FROM tasks WHERE id='N-1'");
}

test('a task already given to the second engineer keeps them when the rule names the engineer template', () => {
  const t = claimed([
    { id: 'e1', template: 'engineer', sort: 1 }, { id: 'e2', template: 'engineer', sort: 2 },
  ], 'e2');
  assert.equal(t.assignee_person_id, 'e2');
  assert.equal(t.assign_reason_code, 'assign_rule');
});

test('a task whose own person is a pm goes to the first working engineer by sort order', () => {
  const t = claimed([
    { id: 'pm1', template: 'pm', sort: 0 }, { id: 'e2', template: 'engineer', sort: 2 }, { id: 'e1', template: 'engineer', sort: 1 },
  ], 'pm1');
  assert.equal(t.assignee_person_id, 'e1');
});

test('a first engineer who is not working is skipped: the first working engineer by sort order takes the task', () => {
  const t = claimed([
    { id: 'e1', template: 'engineer', working: 0, sort: 1 }, { id: 'e2', template: 'engineer', sort: 2 }, { id: 'e3', template: 'engineer', sort: 3 },
  ], null);
  assert.equal(t.assignee_person_id, 'e2');
});

test('a task whose own person is not working falls to the first working engineer', () => {
  const t = claimed([
    { id: 'e1', template: 'engineer', sort: 1 }, { id: 'e2', template: 'engineer', working: 0, sort: 2 },
  ], 'e2');
  assert.equal(t.assignee_person_id, 'e1');
});
