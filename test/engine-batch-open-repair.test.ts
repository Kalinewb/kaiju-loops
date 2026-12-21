import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import type { BatchFailure } from '../server/engine/batch.ts';
import { setup } from './helpers/server.ts';
import { T0, joinMachine, one, seedProject } from './helpers/engine.ts';

const FAILS: BatchFailure[] = [{ cmd: 'npm test', exit: 1 }];

function world() {
  const s = setup();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  const red = (at: number) => applyBatchResult(s.db, startBatch(s.db, 'p1', 'sha-' + at, at)!, { result: 'red', failures: FAILS }, at);
  const made = red(T0 + 1000);
  assert.ok(made.repairTaskId);
  const lastEvent = () => one<any>(s.db, "SELECT * FROM events WHERE kind='red' ORDER BY at DESC, rowid DESC LIMIT 1");
  const project = () => one<any>(s.db, "SELECT * FROM projects WHERE id='p1'");
  return { s, repairId: made.repairTaskId!, red, lastEvent, project };
}

function checkOpenEvent(w: ReturnType<typeof world>) {
  const ev = w.lastEvent();
  const p = w.project();
  assert.equal(ev.task_id, null);
  assert.equal(ev.text_code, 'red_repair_open');
  assert.ok(ev.text_tech && ev.text_plain && ev.text_tech !== ev.text_plain);
  assert.doesNotMatch(ev.text_plain, /\b[A-Z]{1,3}-\d+\b|[0-9a-f]{7,}|npm|\.sh\b|batch|undefined/);
  assert.ok(p.red_code && p.red_code !== 'red_repair_open');
  assert.notEqual(p.red_plain, ev.text_plain);
  assert.notEqual(p.red_tech, ev.text_tech);
}

test('a second red run while a repair is open says so, in both wordings', (t) => {
  const w = world(); t.after(w.s.close);
  const r = w.red(T0 + 30_000);
  assert.equal(r.repairTaskId, undefined);
  checkOpenEvent(w);
});

test('a held repair still counts as open', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id=?").run(w.repairId);
  const r = w.red(T0 + 30_000);
  assert.equal(r.repairTaskId, undefined);
  checkOpenEvent(w);
});

test('after the repair merges, a later red run makes a new repair with the ordinary red event', (t) => {
  const w = world(); t.after(w.s.close);
  w.red(T0 + 30_000);
  assert.equal(w.lastEvent().text_code, 'red_repair_open');
  w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha='sha-fix' WHERE id=?").run(T0 + 40_000, w.repairId);
  const r = w.red(T0 + 50_000);
  assert.ok(r.repairTaskId);
  assert.notEqual(r.repairTaskId, w.repairId);
  const ev = w.lastEvent();
  const p = w.project();
  assert.equal(ev.task_id, r.repairTaskId);
  assert.notEqual(ev.text_code, 'red_repair_open');
  assert.notEqual(ev.text_code, 'red_repair_merged');
  assert.equal(ev.text_code, p.red_code);
  assert.equal(ev.text_plain, p.red_plain);
});
