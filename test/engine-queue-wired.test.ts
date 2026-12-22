import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] };

function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5, test_slots=1').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5 });
  addTask(s.db, 'N-2', 2); addTask(s.db, 'N-3', 3);
  const claim = (free_test_slots = 1) => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const taskOf = (j: ClaimedJob) => one<any>(s.db, 'SELECT task_id FROM jobs WHERE id=?', j.id).task_id as string;
  /** Claims the next job and checks it is a build of the given task. */
  const build = (taskId: string) => { const j = claim(0)!; assert.equal(j.payload.kind, 'build'); assert.equal(taskOf(j), taskId); return j; };
  const open = (taskId: string) => one<any>(s.db, "SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL", taskId);
  return { s, c, ctx, m, claim, finish, build, open, taskOf };
}

test('a task waiting for the tests says how many runs are ahead and about how long, and follows the queue', (t) => {
  const w = world(); t.after(w.s.close);
  const b1 = w.build('N-1'); w.c.tick(1000); w.finish(b1, BUILD_OK);
  const first = w.open('N-1'); const firstStart = first.started_at;
  assert.equal(first.phase, 'waiting_tests');
  assert.equal(first.cause_plain, 'Waiting for the tests to start.');
  assert.equal(first.cause_code, 'waiting_tests');

  // The first task's test run starts and holds the only slot.
  const checks1 = w.claim()!; assert.equal(checks1.payload.kind, 'checks'); assert.equal(w.taskOf(checks1), 'N-1');
  assert.equal(w.open('N-1').phase, 'tests');

  const b2 = w.build('N-2'); w.c.tick(1000); w.finish(b2, BUILD_OK);
  const second = w.open('N-2');
  assert.equal(second.cause_plain, 'Waiting for the tests to start: 1 run is ahead of it.');
  assert.match(second.cause_tech, /1 ahead/);
  assert.doesNotMatch(second.cause_plain, /minute/);
  const secondStart = second.started_at;

  // A finished run gives the project a history: the next one names minutes.
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, state, created_at) VALUES ('old','checks','p1','done',1)").run();
  w.s.db.prepare("INSERT INTO check_runs (id, job_id, layer, cmd, ok, cached, duration_ms) VALUES ('cr1','old','own','x',1,0,5*60000)").run();
  const b3 = w.build('N-3'); w.c.tick(1000); w.finish(b3, BUILD_OK);
  const third = w.open('N-3');
  assert.match(third.cause_plain, /2 runs are ahead of it, about 10 minutes\.$/);
  assert.match(third.cause_tech, /2 ahead · 10 min/);
  // The second task's place did not change in the meantime, but it now has the estimate.
  assert.match(w.open('N-2').cause_plain, /1 run is ahead of it, about 5 minutes\./);

  // The first run ends and the second starts: the third moves up.
  w.finish(checks1, { outcome: 'passed' });
  const checks2 = w.claim()!; assert.equal(w.taskOf(checks2), 'N-2');
  assert.equal(w.open('N-2').phase, 'tests');
  assert.match(w.open('N-3').cause_plain, /1 run is ahead of it, about 5 minutes\./);

  // One waiting_tests row per task, never restarted.
  for (const id of ['N-1', 'N-2', 'N-3']) assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id=? AND phase='waiting_tests'", id).length, 1, id);
  assert.equal(one<any>(w.s.db, "SELECT started_at FROM phases WHERE task_id='N-1' AND phase='waiting_tests'").started_at, firstStart);
  assert.equal(one<any>(w.s.db, "SELECT started_at FROM phases WHERE task_id='N-2' AND phase='waiting_tests'").started_at, secondStart);
});
