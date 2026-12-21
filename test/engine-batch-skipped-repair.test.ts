import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, batchWords, startBatch } from '../server/engine/batch.ts';
import type { BatchFailure } from '../server/engine/batch.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, one, seedProject } from './helpers/engine.ts';

const FAILS: BatchFailure[] = [{ cmd: 'npm test', exit: 1 }];

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const first = startBatch(s.db, 'p1', 'sha-0', T0)!;
  const made = applyBatchResult(s.db, first, { result: 'red', failures: FAILS }, T0 + 1000);
  assert.ok(made.repairTaskId);
  const repairId = made.repairTaskId!;
  const red = (id: string, at: number) => applyBatchResult(s.db, id, { result: 'red', failures: FAILS }, at);
  const lastEvent = () => one<any>(s.db, "SELECT * FROM events WHERE kind='red' ORDER BY at DESC, rowid DESC LIMIT 1");
  const project = () => one<any>(s.db, "SELECT * FROM projects WHERE id='p1'");
  return { s, repairId, red, lastEvent, project };
}

test('a red run with a repair merged during it says so, in both wordings', (t) => {
  const w = world(); t.after(w.s.close);
  const id = startBatch(w.s.db, 'p1', 'sha-old', T0 + 10_000)!;
  w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha='sha-fix' WHERE id=?").run(T0 + 20_000, w.repairId);
  const r = w.red(id, T0 + 30_000);
  assert.equal(r.repairTaskId, undefined);
  const ev = w.lastEvent();
  assert.equal(ev.kind, 'red');
  assert.equal(ev.task_id, null);
  assert.equal(ev.text_code, 'red_repair_merged');
  assert.ok(ev.text_tech && ev.text_plain && ev.text_tech !== ev.text_plain);
  assert.doesNotMatch(ev.text_plain, /\b[A-Z]{1,3}-\d+\b|[0-9a-f]{7,}|npm|\.sh\b|batch|undefined/);
  const p = w.project();
  assert.ok(p.red_code && p.red_code !== 'red_repair_merged');
  assert.ok(p.red_plain && p.red_plain !== ev.text_plain);
});

test('a red run with a repair task still open names the open repair in the event', (t) => {
  const w = world(); t.after(w.s.close);
  const id = startBatch(w.s.db, 'p1', 'sha-old', T0 + 10_000)!;
  const r = w.red(id, T0 + 30_000);
  assert.equal(r.repairTaskId, undefined);
  const ev = w.lastEvent();
  const p = w.project();
  assert.equal(ev.task_id, null);
  assert.equal(ev.text_code, 'red_repair_open');
  assert.notEqual(ev.text_code, 'red_repair_merged');
  assert.notEqual(ev.text_code, p.red_code);
  assert.equal(ev.text_tech, batchWords('red_repair_open').tech);
  assert.equal(ev.text_plain, batchWords('red_repair_open').plain);
  assert.notEqual(ev.text_tech, p.red_tech);
  assert.notEqual(ev.text_plain, p.red_plain);
  assert.ok(p.red_code && p.red_tech && p.red_plain);
  assert.equal(w.s.db.prepare("SELECT count(*) c FROM tasks WHERE kind='repair'").get()!.c, 1);
});
