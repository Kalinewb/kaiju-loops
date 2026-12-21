// A task that starts waiting for the red main line gets one line in its own history, with a code and both wordings.
// A repeat claim, a Critical or repair task and a prototype project get none; a new wait after green and red again gets a new one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { applyBatchResult, startBatch } from '../server/engine/batch.ts';
import { isWordCode } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

function world(stage = 'development') {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5, projectStage: stage as never });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  s.db.prepare("UPDATE tasks SET priority='medium' WHERE id='N-1'").run();
  s.db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(T0 - 60_000, 'p1');
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const lines = (id: string) => all<any>(s.db, "SELECT * FROM events WHERE task_id=? AND text_code='red_wait_started'", id);
  return { s, claim, lines };
}

test('the first claim that holds a ready task writes one line with a code and both wordings', (t) => {
  const w = world(); t.after(w.s.close);
  w.claim();
  const rows = w.lines('N-1');
  assert.equal(rows.length, 1);
  const e = rows[0];
  assert.equal(e.kind, 'red');
  assert.equal(e.actor_kind, 'system');
  assert.equal(e.text_plain_by, 'template');
  assert.ok(isWordCode(e.text_code));
  assert.ok(e.text_tech.length > 0 && e.text_tech !== e.text_plain);
  assert.match(e.text_plain, /Notch/);
  assert.deepEqual(JSON.parse(e.data), { red_since: T0 - 60_000 });
});

test('a second and third claim write no second line', (t) => {
  const w = world(); t.after(w.s.close);
  w.claim(); w.claim(); w.claim();
  assert.equal(w.lines('N-1').length, 1);
});

test('a Critical task and a repair task get none', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-2', 2, { priority: 'critical' });
  addTask(w.s.db, 'N-3', 3, { kind: 'repair' });
  w.claim(); w.claim();
  assert.equal(w.lines('N-2').length, 0);
  assert.equal(w.lines('N-3').length, 0);
  assert.equal(w.lines('N-1').length, 1);
});

test('a project in prototype stage gets none', (t) => {
  const w = world('prototype'); t.after(w.s.close);
  w.claim();
  assert.equal(all(w.s.db, "SELECT 1 FROM events WHERE text_code='red_wait_started'").length, 0);
});

test('after the main line turns green and red again, a new wait writes a new line', (t) => {
  const w = world(); t.after(w.s.close);
  w.claim();
  assert.equal(w.lines('N-1').length, 1);
  applyBatchResult(w.s.db, startBatch(w.s.db, 'p1', 'sha1', T0 + 1000)!, { result: 'green' }, T0 + 2000);
  w.s.db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(T0 + 3000, 'p1');
  w.claim();
  const rows = w.lines('N-1');
  assert.equal(rows.length, 2);
  assert.deepEqual(JSON.parse(rows[1].data), { red_since: T0 + 3000 });
});
