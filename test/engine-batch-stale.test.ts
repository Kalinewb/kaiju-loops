import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, isBatchDue, startBatch } from '../server/engine/batch.ts';
import type { BatchFailure } from '../server/engine/batch.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';

const FAILS: BatchFailure[] = [{ cmd: 'npm test', exit: 1 }];

/** A red project with its one open repair task, made by a first red run. */
function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const first = startBatch(s.db, 'p1', 'sha-0', T0)!;
  const made = applyBatchResult(s.db, first, { result: 'red', failures: FAILS }, T0 + 1000);
  assert.ok(made.repairTaskId);
  const repairId = made.repairTaskId!;
  const mergeRepair = (at: number, sha: string) =>
    s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha=? WHERE id=?").run(at, sha, repairId);
  const red = (id: string, at: number) => applyBatchResult(s.db, id, { result: 'red', failures: FAILS }, at);
  const repairs = () => all<any>(s.db, "SELECT * FROM tasks WHERE kind='repair' AND project_id='p1' ORDER BY seq");
  const lastEvent = () => one<any>(s.db, "SELECT * FROM events WHERE kind='red' ORDER BY at DESC, rowid DESC LIMIT 1");
  return { s, m, repairId, mergeRepair, red, repairs, lastEvent };
}

test('a red run that started before the repair merged creates no second task; the next run decides', (t) => {
  const w = world(); t.after(w.s.close);
  const id = startBatch(w.s.db, 'p1', 'sha-old', T0 + 10_000)!;
  w.mergeRepair(T0 + 20_000, 'sha-fix');
  const r = w.red(id, T0 + 30_000);
  assert.equal(r.outcome, 'red');
  assert.equal(r.repairTaskId, undefined);
  assert.equal(w.repairs().length, 1);
  assert.notEqual(one<any>(w.s.db, "SELECT red_since FROM projects WHERE id='p1'").red_since, null);
  const ev = w.lastEvent();
  assert.equal(ev.task_id, null);
  assert.equal(ev.at, T0 + 30_000);
  assert.equal(isBatchDue(w.s.db, 'p1', T0 + 30_001), true);

  // The next run includes the repair; still red, so it makes a new repair task as today.
  const next = startBatch(w.s.db, 'p1', 'sha-fix', T0 + 31_000)!;
  const again = w.red(next, T0 + 32_000);
  assert.ok(again.repairTaskId);
  assert.equal(w.repairs().length, 2);
  assert.equal(w.lastEvent().task_id, again.repairTaskId);
});

test('a run that started after the repair merged creates a repair task', (t) => {
  const w = world(); t.after(w.s.close);
  w.mergeRepair(T0 + 5_000, 'sha-fix');
  const id = startBatch(w.s.db, 'p1', 'sha-fix-2', T0 + 6_000)!;
  const r = w.red(id, T0 + 7_000);
  assert.ok(r.repairTaskId);
  assert.equal(w.repairs().length, 2);
});

test('a run that tested the repair\'s own commit creates a repair task', (t) => {
  const w = world(); t.after(w.s.close);
  const id = startBatch(w.s.db, 'p1', 'sha-fix', T0 + 10_000)!;
  w.mergeRepair(T0 + 20_000, 'sha-fix');
  const r = w.red(id, T0 + 30_000);
  assert.ok(r.repairTaskId);
  assert.equal(w.repairs().length, 2);
});

test('another project\'s merged repair changes nothing', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES ('p2','O','Other',NULL,?,'development',?)").run(w.m.machine_id, T0);
  addTask(w.s.db, 'O-1', 99, { stage: 'merged', kind: 'repair' });
  w.s.db.prepare("UPDATE tasks SET project_id='p2', merged_at=?, merged_sha='sha-other' WHERE id='O-1'").run(T0 + 20_000);
  const id = startBatch(w.s.db, 'p1', 'sha-old', T0 + 10_000)!;
  // p1's own repair is still open here, so close it as dropped to leave only the other project's merged one.
  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id=?").run(w.repairId);
  const r = w.red(id, T0 + 30_000);
  assert.ok(r.repairTaskId);
  assert.equal(w.repairs().length, 2);
});
