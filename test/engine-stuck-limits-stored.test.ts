import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadPrompt } from '../server/engine/roles/lead-prompt.ts';
import { setup } from './helpers/server.ts';
import { addTask, joinMachine, seedProject, T0 } from './helpers/engine.ts';

// The lead's stuck verdict follows the limits stored on the project's loop (loops.stuck_failures, loops.stuck_hours):
// NULL, or a number outside its range, gives the default.

const MINUTE = 60_000;
const HOUR = 3_600_000;
const NOW = T0 + 10 * HOUR;

type Line = { id: string; stuck: Record<string, unknown> | null };

function world(limits: { failures?: number | null; hours?: number | null } = {}) {
  const s = setup();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare('UPDATE loops SET stuck_failures=?, stuck_hours=? WHERE project_id=?').run(limits.failures ?? null, limits.hours ?? null, 'p1');
  return s;
}
type World = ReturnType<typeof world>;
const stuckOf = (s: World, id: string) => {
  const text = buildLeadPrompt(s.db, 'p1', NOW)!;
  return (JSON.parse(text.slice(text.indexOf('[\n'))) as Line[]).find((x) => x.id === id)!.stuck;
};
const failTwice = (s: World, task = 'N-1') => {
  for (const n of [1, 2])
    s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,?,?,?,'checks_failed',1,'checks_failed')")
      .run(`${task}-a${n}`, task, n, T0 + n, T0 + n + 1);
};
const inStage = (s: World, id: string, stage: string, minutes: number) => {
  addTask(s.db, id, 2, { stage });
  s.db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(NOW - minutes * MINUTE, id);
};

test('a loop with no stored limits judges by the default of two failures', (t) => {
  const s = world(); t.after(s.close);
  failTwice(s);
  assert.deepEqual(stuckOf(s, 'N-1'), { code: 'stuck_same_failure', times: 2, fail: 'checks_failed' });
});

test('a loop that stores three failures does not call two failures stuck, and does call three', (t) => {
  const s = world({ failures: 3 }); t.after(s.close);
  failTwice(s);
  assert.equal(stuckOf(s, 'N-1'), null);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES ('N-1-a3','N-1',3,?,?,'checks_failed',1,'checks_failed')").run(T0 + 3, T0 + 4);
  assert.deepEqual(stuckOf(s, 'N-1'), { code: 'stuck_same_failure', times: 3, fail: 'checks_failed' });
});

test('90 minutes in review is not stuck by default, and is stuck when the loop stores one hour', (t) => {
  const s = world(); t.after(s.close);
  inStage(s, 'N-2', 'review', 90);
  assert.equal(stuckOf(s, 'N-2'), null);
  s.db.prepare('UPDATE loops SET stuck_hours=1 WHERE project_id=?').run('p1');
  assert.deepEqual(stuckOf(s, 'N-2'), { code: 'stuck_long_stage', stage: 'review', hours: 1 });
});

test('a stored limit outside its range falls back to the default', (t) => {
  for (const bad of [99, 0, 1, -3]) {
    const s = world({ failures: bad, hours: bad === 99 ? 999 : 0 });
    try {
      failTwice(s);
      assert.deepEqual(stuckOf(s, 'N-1'), { code: 'stuck_same_failure', times: 2, fail: 'checks_failed' }, `stuck_failures ${bad}`);
      inStage(s, 'N-2', 'tests', 90);
      assert.equal(stuckOf(s, 'N-2'), null, `stuck_hours ${bad === 99 ? 999 : 0}`);
    } finally { s.close(); }
  }
});

test('a project with no loop is judged by the defaults', (t) => {
  const s = setup(); t.after(s.close);
  seedProject(s.db, joinMachine(s.db).machine_id, { loop: false });
  failTwice(s);
  assert.deepEqual(stuckOf(s, 'N-1'), { code: 'stuck_same_failure', times: 2, fail: 'checks_failed' });
});
