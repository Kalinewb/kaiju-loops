// A stored list that is valid JSON but not a list of paths ({}, "x", null) must not stop a claim, an assignment or a risk check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { chooseAssignee } from '../server/engine/assign.ts';
import { assessAttempt } from '../server/engine/payload.ts';
import { storedList } from '../server/engine/stored-list.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

test('storedList keeps the text items of an array and gives an empty list for anything else', () => {
  assert.deepEqual(storedList('["a", 3, "b"]'), ['a', 'b']);
  assert.deepEqual(storedList('not json'), []);
  for (const bad of ['{}', '"x"', 'null', '7', 'true']) assert.deepEqual(storedList(bad), [], bad);
  assert.deepEqual(storedList(null), []);
  assert.deepEqual(storedList(undefined), []);
});

function damagedWorld() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5 });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  s.db.prepare("INSERT INTO sensitive_areas (id, project_id, name, globs, sort) VALUES ('s1','p1','Payments','[\"src/pay/**\"]',0)").run();
  const clean = assessAttempt(s.db, 'N-1', []);
  s.db.prepare("UPDATE tasks SET files='{}' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, files_changed) VALUES ('a1','N-1',1,?,'\"x\"')").run(c.now);
  s.db.prepare("UPDATE sensitive_areas SET globs='{}'").run();
  return { s, ctx, m, clean };
}

test('a damaged planned list, changed list and area list do not stop a claim', () => {
  const w = damagedWorld();
  const job = claimWork(w.ctx, w.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(job, 'work is handed out');
});

test('a damaged planned list and area list do not stop the assignment', () => {
  const w = damagedWorld();
  const t = one<any>(w.s.db, "SELECT * FROM tasks WHERE id='N-1'");
  assert.doesNotThrow(() => chooseAssignee(w.s.db, t));
});

test('a damaged area list answers as for no files and no area hits', () => {
  const w = damagedWorld();
  assert.deepEqual(assessAttempt(w.s.db, 'N-1', []), w.clean);
});
