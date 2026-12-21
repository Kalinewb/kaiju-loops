import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadPrompt } from '../server/engine/roles/lead-prompt.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, joinMachine, seedProject, T0 } from './helpers/engine.ts';

const MIN = 60_000;
const NOW = T0 + 200 * MIN;

type Line = { id: string; waits_for: string[]; last_failure: { code: string; why: string; attempt: number } | null; blocked_deps: string[] };

function world() {
  const s = setup();
  seedProject(s.db, joinMachine(s.db).machine_id);
  return s;
}
type World = ReturnType<typeof world>;
const listOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('[\n'))) as Line[];
const line = (s: World, id: string) => listOf(buildLeadPrompt(s.db, 'p1', NOW)!).find((x) => x.id === id)!;
const attempt = (s: World, task: string, n: number, code: string | null, plain: string | null) =>
  s.db.prepare('INSERT INTO attempts (id, task_id, n, started_at, ended_at, fail_code, fail_plain) VALUES (?,?,?,?,?,?,?)')
    .run(`${task}-a${n}`, task, n, T0 + n, T0 + n + 1, code, plain);
const phase = (s: World, id: string, task: string, code: string | null) =>
  s.db.prepare('INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_plain, started_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, task, 'p1', code ? 'waiting_start' : 'building', code, code ? 'Because.' : null, NOW - 5 * MIN);
const dep = (s: World, task: string, on: string) => s.db.prepare('INSERT INTO task_deps (task_id, dep_id) VALUES (?,?)').run(task, on);

test('last_failure is the latest attempt with a fail code: its code, text and number', (t) => {
  const s = world(); t.after(s.close);
  attempt(s, 'N-1', 1, 'limit_reached', 'Old.');
  attempt(s, 'N-1', 2, 'checks_failed', 'The checks failed twice.');
  assert.deepEqual(line(s, 'N-1').last_failure, { code: 'checks_failed', why: 'The checks failed twice.', attempt: 2 });
});

test('a latest attempt without a code shows the older failure; no failures show null', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2);
  attempt(s, 'N-1', 1, 'limit_reached', 'Old.');
  attempt(s, 'N-1', 2, null, null);
  assert.deepEqual(line(s, 'N-1').last_failure, { code: 'limit_reached', why: 'Old.', attempt: 1 });
  assert.equal(line(s, 'N-2').last_failure, null);
});

test('an empty fail_plain falls back to the plain words of the code', (t) => {
  const s = world(); t.after(s.close);
  attempt(s, 'N-1', 1, 'checks_failed', '');
  assert.equal(line(s, 'N-1').last_failure!.why, words('checks_failed').plain);
});

test('blocked_deps names dependencies with an open cause, in order, and none otherwise', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2); addTask(s.db, 'N-3', 3); addTask(s.db, 'N-4', 4);
  phase(s, 'ph1', 'N-2', 'limit_reached');
  phase(s, 'ph2', 'N-3', null);
  dep(s, 'N-4', 'N-3'); dep(s, 'N-4', 'N-2');
  assert.deepEqual(line(s, 'N-4').waits_for, ['N-2', 'N-3']);
  assert.deepEqual(line(s, 'N-4').blocked_deps, ['N-2']);
  dep(s, 'N-1', 'N-3');
  assert.deepEqual(line(s, 'N-1').blocked_deps, []);
});

test('a blocked dependency cut from the long list is still named', (t) => {
  const s = world(); t.after(s.close);
  // 101 tasks wait on something, so the oldest, N-1, is cut; N-101 waits for it and is shown.
  for (let i = 2; i <= 101; i++) { addTask(s.db, `N-${i}`, i); phase(s, `ph${i}`, `N-${i}`, 'limit_reached'); }
  phase(s, 'ph1', 'N-1', 'limit_reached');
  dep(s, 'N-101', 'N-1');
  const list = listOf(buildLeadPrompt(s.db, 'p1', NOW)!);
  assert.equal(list.length, 100);
  assert.ok(!list.some((x) => x.id === 'N-1'));
  assert.deepEqual(list.find((x) => x.id === 'N-101')!.blocked_deps, ['N-1']);
});

test('a merged dependency is never blocked', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2);
  phase(s, 'ph1', 'N-1', 'limit_reached');
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  dep(s, 'N-2', 'N-1');
  assert.deepEqual(line(s, 'N-2').blocked_deps, []);
});

test('two builds with the same now are identical and the instructions explain the new fields', (t) => {
  const s = world(); t.after(s.close);
  attempt(s, 'N-1', 1, 'checks_failed', 'Failed.');
  const a = buildLeadPrompt(s.db, 'p1', NOW)!;
  assert.equal(a, buildLeadPrompt(s.db, 'p1', NOW));
  assert.ok(a.includes('last_failure is why the latest failed attempt'));
  assert.ok(a.includes('cannot run before them'));
});
