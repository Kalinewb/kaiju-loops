// The plain reason for waiting on a red main line says what is true: Critical tasks and repairs still run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import { claimWork } from '../server/engine/claim.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

test('waiting_red plain text names Critical tasks and repairs, the project and the time', () => {
  const w = words('waiting_red', { project: 'Notch', since: '01:22' });
  assert.match(w.plain, /Critical/);
  assert.match(w.plain, /repair/);
  assert.match(w.plain, /Notch/);
  assert.match(w.plain, /01:22/);
  assert.notEqual(w.plain, w.tech);
});

test('waiting_red with no parameters still reads plainly', () => {
  const w = words('waiting_red', {});
  assert.match(w.plain, /the project's main line/);
  assert.match(w.plain, /repair/);
});

test('the phase written for a held Medium task carries the same plain words', (t) => {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 5, projectStage: 'development' as never });
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  s.db.prepare("UPDATE tasks SET priority='medium' WHERE id='N-1'").run();
  s.db.prepare('UPDATE projects SET red_since=? WHERE id=?').run(T0 - 60_000, 'p1');
  assert.equal(claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 }), null);
  const open = all<any>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', 'N-1');
  assert.equal(open.length, 1);
  assert.equal(open[0].cause_code, 'waiting_red');
  const proj = one<any>(s.db, 'SELECT name, red_since FROM projects WHERE id=?', 'p1');
  const m2 = open[0].cause_plain.match(/main line(?: since ([^.]+))?\./);
  assert.ok(m2);
  const expected = words('waiting_red', { project: proj.name, since: m2![1] });
  assert.equal(open[0].cause_plain, expected.plain);
  assert.match(open[0].cause_plain, /repair/);
});
