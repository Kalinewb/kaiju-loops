import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadPrompt } from '../server/engine/roles/lead-prompt.ts';
import { setup } from './helpers/server.ts';
import { addTask, joinMachine, seedProject, T0 } from './helpers/engine.ts';

const HOUR = 3_600_000;
const NOW = T0 + 10 * HOUR;

type Line = { id: string; stuck: Record<string, unknown> | null };

function world() {
  const s = setup();
  seedProject(s.db, joinMachine(s.db).machine_id);
  return s;
}
type World = ReturnType<typeof world>;
const prompt = (s: World) => buildLeadPrompt(s.db, 'p1', NOW)!;
const line = (s: World, id: string) => (JSON.parse(prompt(s).slice(prompt(s).indexOf('[\n'))) as Line[]).find((x) => x.id === id)!;
const attempt = (s: World, task: string, n: number, counted: number, code: string) =>
  s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,?,?,?,'checks_failed',?,?)")
    .run(`${task}-a${n}`, task, n, T0 + n, T0 + n + 1, counted, code);

test('two counted attempts with the same failure make the task stuck', (t) => {
  const s = world(); t.after(s.close);
  attempt(s, 'N-1', 1, 1, 'checks_failed');
  attempt(s, 'N-1', 2, 1, 'checks_failed');
  assert.deepEqual(line(s, 'N-1').stuck, { code: 'stuck_same_failure', times: 2, fail: 'checks_failed' });
});

test('hours in one working stage make the task stuck', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2, { stage: 'tests' });
  s.db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(NOW - 5 * HOUR, 'N-2');
  assert.deepEqual(line(s, 'N-2').stuck, { code: 'stuck_long_stage', stage: 'tests', hours: 5 });
});

test('a fresh task, one failure, and an uncounted second attempt are not stuck', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2); addTask(s.db, 'N-3', 3);
  s.db.prepare('UPDATE tasks SET stage_since=? WHERE id IN (?,?,?)').run(NOW - 1000, 'N-1', 'N-2', 'N-3');
  attempt(s, 'N-2', 1, 1, 'checks_failed');
  attempt(s, 'N-3', 1, 1, 'checks_failed');
  attempt(s, 'N-3', 2, 0, 'checks_failed');
  assert.equal(line(s, 'N-1').stuck, null);
  assert.equal(line(s, 'N-2').stuck, null);
  assert.equal(line(s, 'N-3').stuck, null);
});

test('a held task with two same failures is not stuck', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2, { stage: 'held' });
  attempt(s, 'N-2', 1, 1, 'checks_failed');
  attempt(s, 'N-2', 2, 1, 'checks_failed');
  assert.equal(line(s, 'N-2').stuck, null);
});

test('the prompt explains the stuck field', (t) => {
  const s = world(); t.after(s.close);
  assert.match(prompt(s), /- stuck is set when a task failed the same way several times in a row/);
});
