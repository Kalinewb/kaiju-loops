// After a bisect has taken a change out, the red main line is tested again at once, on the commit that holds the revert,
// so that it can turn green and the reopened task can start. The clock is fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isBatchDue } from '../server/engine/batch.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const RED_ENDED = T0 - 60_000;

function world(o: { merged?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5 });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  s.db.prepare("UPDATE projects SET check_config=?, red_since=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }), T0 - 3600_000);
  // N-1 is the reverted task, back to ready: its merge is cleared. N-2 merged after it and is still in.
  if (o.merged !== false) {
    addTask(s.db, 'N-2', 2, { stage: 'merged' });
    s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha='sha-newest' WHERE id='N-2'").run(T0 - 7200_000);
  }
  s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at, result, failures, revert_sha) VALUES ('b1','p1','sha-red',?,?,'red','[]','sha-revert')")
    .run(T0 - 120_000, RED_ENDED);
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (jobId: string, req: any) => finishWork(ctx, m.machine_id, jobId, req);
  return { s, c, claim, finish };
}

test('a red run with a revert commit is due at once and tests the revert commit, not the newest merge', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(isBatchDue(w.s.db, 'p1', T0), true);
  const job = w.claim()!;
  assert.equal(job.payload.kind, 'batch');
  assert.equal((job.payload as any).sha, 'sha-revert');
  assert.equal(one<any>(w.s.db, 'SELECT sha FROM batches WHERE id=?', (job.payload as any).batch_id).sha, 'sha-revert');
});

test('the same when no merged task is left', (t) => {
  const w = world({ merged: false }); t.after(w.s.close);
  assert.equal(isBatchDue(w.s.db, 'p1', T0), true);
  assert.equal((w.claim()!.payload as any).sha, 'sha-revert');
});

test('a run that could not run after the revert is not due again at once, and the revert commit is tested 30 minutes later', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at) VALUES ('b2','p1','sha-revert',?,?)").run(RED_ENDED + 1000, RED_ENDED + 2000);
  w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at) VALUES ('j2','batch','p1','{\"batch_id\":\"b2\"}','done',?)").run(RED_ENDED + 1000);
  assert.equal(isBatchDue(w.s.db, 'p1', T0), false);
  assert.equal(w.claim(), null);
  w.c.now = RED_ENDED + 2000 + 30 * 60_000;
  assert.equal(isBatchDue(w.s.db, 'p1', w.c.now), true);
  assert.equal((w.claim()!.payload as any).sha, 'sha-revert');
});

test('a task that merged after the red run ended makes the newest merged commit the one tested', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-3', 3, { stage: 'merged' });
  w.s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha='sha-after' WHERE id='N-3'").run(RED_ENDED + 5000);
  assert.equal(isBatchDue(w.s.db, 'p1', T0), true);
  assert.equal((w.claim()!.payload as any).sha, 'sha-after');
});

test('a project with no revert commit behaves as before', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE batches SET revert_sha=NULL WHERE id='b1'").run();
  assert.equal(isBatchDue(w.s.db, 'p1', T0), false);
  assert.equal(isBatchDue(w.s.db, 'p1', RED_ENDED + 6 * 3600_000), true);
});

test('green on the revert commit ends the red line and the reopened task is handed out as a build job', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.claim()!.payload.kind, 'batch', 'first the run on the revert commit');
  // the batch job is leased; the reopened task is held by the red line on a later claim only if one was made
  const job = one<any>(w.s.db, "SELECT id FROM jobs WHERE kind='batch'");
  const held = w.claim();
  assert.equal(held, null);
  assert.equal(one<any>(w.s.db, "SELECT phase FROM phases WHERE task_id='N-1' AND ended_at IS NULL").phase, 'waiting_red');
  w.c.tick();
  w.finish(job.id, { result: { outcome: 'green' } });
  assert.equal(one<any>(w.s.db, "SELECT red_since FROM projects WHERE id='p1'").red_since, null);
  assert.equal(one<any>(w.s.db, "SELECT phase FROM phases WHERE task_id='N-1' AND ended_at IS NULL").phase, 'waiting_start');
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-1' AND ended_at IS NULL AND phase='waiting_red'").length, 0);
  const build = w.claim()!;
  assert.equal(build.payload.kind, 'build');
  assert.equal(one<any>(w.s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage, 'building');
});
