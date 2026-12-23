// What a setup step has cost (server/engine/setup-cost.ts): the runs of the project's jobs of that kind, added up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createJob } from '../server/engine/jobs.ts';
import { LOOKS_JOBS } from '../server/engine/looks-job.ts';
import { MOCK_JOBS } from '../server/engine/mock-job.ts';
import { PROMISES_JOBS } from '../server/engine/promises-job.ts';
import { READ_JOBS } from '../server/engine/read-job.ts';
import { setupCost } from '../server/engine/setup-cost.ts';
import { START_JOBS } from '../server/engine/start-job.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, seedProject } from './helpers/engine.ts';

const KINDS = [
  { role: 'start', jobs: START_JOBS },
  { role: 'read', jobs: READ_JOBS },
  { role: 'looks', jobs: LOOKS_JOBS },
  { role: 'mock', jobs: MOCK_JOBS },
  { role: 'promises', jobs: PROMISES_JOBS },
];

/** Project `p1` with its build task, and a second project `p2`. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId);
  s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at) VALUES ('p2','O','Other',?,'development',?)").run(machineId, T0);
  return { db: s.db, machineId };
}

/** A job of a role (or a build job for none) with one run of the given cost. */
function run(db: DatabaseSync, machineId: string, role: string | null, usd: number | null, o: { project?: string; job?: string; run?: string } = {}) {
  const projectId = o.project ?? 'p1';
  const id = createJob(db, role
    ? { kind: 'role', projectId, machineId, payload: { role_name: role } }
    : { kind: 'build', projectId, machineId, taskId: 'N-1' }, T0);
  db.prepare('UPDATE jobs SET state=? WHERE id=?').run(o.job ?? 'done', id);
  db.prepare('INSERT INTO model_runs (id, job_id, project_id, role, started_at, cost_usd, state) VALUES (?,?,?,?,?,?,?)')
    .run(randomUUID(), id, projectId, role ?? 'engineer', T0, usd, o.run ?? 'ok');
}

for (const { role, jobs } of KINDS) {
  test(`${role}: two jobs of the kind are added up, also when one failed or was lost`, (t) => {
    for (const [job, state] of [['done', 'ok'], ['failed', 'error'], ['lost', 'aborted']]) {
      const { db, machineId } = world(t);
      run(db, machineId, role, 0.25);
      run(db, machineId, role, 0.5, { job, run: state });
      assert.equal(setupCost(db, 'p1', jobs), 0.75, job);
    }
  });

  test(`${role}: runs of the other kinds, of a build job and of another project are not counted`, (t) => {
    const { db, machineId } = world(t);
    run(db, machineId, role, 0.25);
    for (const other of KINDS) if (other.role !== role) run(db, machineId, other.role, 1);
    run(db, machineId, null, 2);
    run(db, machineId, role, 4, { project: 'p2' });
    assert.equal(setupCost(db, 'p1', jobs), 0.25);
    assert.equal(setupCost(db, 'p2', jobs), 4);
  });

  test(`${role}: an unknown cost counts as nothing, and no run at all gives 0`, (t) => {
    const { db, machineId } = world(t);
    assert.equal(setupCost(db, 'p1', jobs), 0);
    run(db, machineId, role, null);
    assert.equal(setupCost(db, 'p1', jobs), 0);
    run(db, machineId, role, 0.5);
    assert.equal(setupCost(db, 'p1', jobs), 0.5);
  });
}
