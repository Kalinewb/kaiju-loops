// busyEngineers is the one count of engineers in use that the lead, triage, split and build claims measure against the slots.
import test from 'node:test';
import assert from 'node:assert/strict';
import { busyEngineers } from '../server/engine/busy.ts';
import { createJob } from '../server/engine/jobs.ts';
import { addTask, joinMachine, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES ('p2','O','Other',NULL,?,'development',?)").run(m.machine_id, T0);
  const role = (name: string, projectId = 'p1') => createJob(s.db, { kind: 'role', projectId, machineId: m.machine_id, payload: { kind: 'role', role_name: name } }, T0);
  const state = (id: string, st: string) => s.db.prepare('UPDATE jobs SET state=? WHERE id=?').run(st, id);
  const count = (held: string[] = [], leaving?: 'triage' | 'split' | 'lead') => busyEngineers(s.db, 'p1', new Set(held), leaving);
  return { s, m, role, state, count };
}

test('a task that is building or in review counts, a held one and one in another stage do not', () => {
  const { s, count } = world();
  assert.equal(count(), 0);
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  assert.equal(count(), 1);
  addTask(s.db, 'N-2', 2, { stage: 'review' });
  assert.equal(count(), 2);
  assert.equal(count(['N-2']), 1);
  for (const stage of ['ready', 'held', 'merged', 'triage']) {
    s.db.prepare('UPDATE tasks SET stage=?').run(stage);
    assert.equal(count(), 0, stage);
  }
});

test('an open triage, split or lead job adds one each; a finished one and another project\'s add none', () => {
  const { role, state, count } = world();
  const t = role('pm');
  assert.equal(count(), 1);
  const sp = role('split');
  state(sp, 'leased');
  assert.equal(count(), 2);
  role('lead');
  assert.equal(count(), 3);
  state(t, 'done');
  assert.equal(count(), 2);
  state(sp, 'failed');
  assert.equal(count(), 1);
  role('pm', 'p2'); role('split', 'p2'); role('lead', 'p2');
  assert.equal(count(), 1);
});

test('leaving removes exactly the jobs of that kind', () => {
  const { s, role, count } = world();
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  role('pm'); role('pm'); role('split'); role('lead');
  assert.equal(count(), 5);
  assert.equal(count([], 'triage'), 3);
  assert.equal(count([], 'split'), 4);
  assert.equal(count([], 'lead'), 4);
});
