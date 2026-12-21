import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadPrompt } from '../server/engine/roles/lead-prompt.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { addTask, joinMachine, seedProject, T0 } from './helpers/engine.ts';

const MIN = 60_000;
const NOW = T0 + 200 * MIN;

type Line = { id: string; in_stage_minutes: number; waiting: { code: string; why: string; minutes: number } | null };

function world() {
  const s = setup();
  seedProject(s.db, joinMachine(s.db).machine_id);
  return s;
}
const listOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('[\n'))) as Line[];
const phase = (s: ReturnType<typeof world>, id: string, task: string, name: string, code: string | null, plain: string | null, at: number) =>
  s.db.prepare('INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_plain, started_at) VALUES (?,?,?,?,?,?,?)').run(id, task, 'p1', name, code, plain, at);

test('an open waiting phase shows its code, its plain text and its minutes; the stage time comes from stage_since', (t) => {
  const s = world(); t.after(s.close);
  phase(s, 'ph1', 'N-1', 'waiting_start', 'limit_reached', 'The provider limit is reached.', NOW - 90 * MIN);
  const n1 = listOf(buildLeadPrompt(s.db, 'p1', NOW)!).find((x) => x.id === 'N-1')!;
  assert.deepEqual(n1.waiting, { code: 'limit_reached', why: 'The provider limit is reached.', minutes: 90 });
  assert.equal(n1.in_stage_minutes, 200);
});

test('no open phase, or an open phase without a cause, shows waiting null', (t) => {
  const s = world(); t.after(s.close);
  addTask(s.db, 'N-2', 2);
  addTask(s.db, 'N-3', 3);
  phase(s, 'ph1', 'N-3', 'building', null, null, NOW - 5 * MIN);
  const list = listOf(buildLeadPrompt(s.db, 'p1', NOW)!);
  assert.equal(list.find((x) => x.id === 'N-2')!.waiting, null);
  assert.equal(list.find((x) => x.id === 'N-3')!.waiting, null);
  assert.equal(list.find((x) => x.id === 'N-1')!.waiting, null);
});

test('a cause code with an empty plain text gets the plain text of the code', (t) => {
  const s = world(); t.after(s.close);
  const code = 'checks_failed';
  const plain = words(code).plain;
  assert.notEqual(plain, words('no_such_code').plain);
  phase(s, 'ph1', 'N-1', 'held', code, '', NOW - 10 * MIN);
  assert.deepEqual(listOf(buildLeadPrompt(s.db, 'p1', NOW)!)[0].waiting, { code, why: plain, minutes: 10 });
});

test('two prompts built with the same now are identical, and the instructions explain waiting', (t) => {
  const s = world(); t.after(s.close);
  phase(s, 'ph1', 'N-1', 'waiting_start', 'limit_reached', 'Limit.', NOW - 3 * MIN);
  const a = buildLeadPrompt(s.db, 'p1', NOW)!;
  assert.equal(a, buildLeadPrompt(s.db, 'p1', NOW));
  assert.ok(a.includes('waiting is what a task is blocked on'));
});

test('a stage_since after now gives 0, not a negative number', (t) => {
  const s = world(); t.after(s.close);
  s.db.prepare("UPDATE tasks SET stage_since=? WHERE id='N-1'").run(NOW + 30 * MIN);
  phase(s, 'ph1', 'N-1', 'waiting_start', 'limit_reached', 'Limit.', NOW + 5 * MIN);
  const n1 = listOf(buildLeadPrompt(s.db, 'p1', NOW)!)[0];
  assert.equal(n1.in_stage_minutes, 0);
  assert.equal(n1.waiting!.minutes, 0);
});
