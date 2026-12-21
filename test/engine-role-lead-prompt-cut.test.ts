import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadPrompt } from '../server/engine/roles/lead-prompt.ts';
import { setup } from './helpers/server.ts';
import { addTask, joinMachine, seedProject, T0 } from './helpers/engine.ts';

const NOW = T0 + 1_000_000;
type Line = { id: string; waiting: { code: string } | null };

function world(count: number) {
  const s = setup();
  seedProject(s.db, joinMachine(s.db).machine_id);
  for (let i = 2; i <= count; i++) addTask(s.db, `N-${i}`, i);
  return s;
}
const listOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('[\n'))) as Line[];
const wait = (s: ReturnType<typeof world>, task: string) =>
  s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_plain, started_at) VALUES (?,?,?,?,?,?,?)")
    .run(`ph-${task}`, task, 'p1', 'waiting_start', 'limit_reached', 'The provider limit is reached.', T0);

test('the oldest task, waiting on something, is kept and 5 others are cut', (t) => {
  const s = world(105); t.after(s.close);
  wait(s, 'N-1');
  const prompt = buildLeadPrompt(s.db, 'p1', NOW)!;
  const list = listOf(prompt);
  assert.equal(list.length, 100);
  assert.ok(list.some((x) => x.id === 'N-1' && x.waiting?.code === 'limit_reached'));
  assert.ok(list.some((x) => x.id === 'N-105'));
  for (const gone of ['N-2', 'N-3', 'N-4', 'N-5', 'N-6']) assert.ok(!list.some((x) => x.id === gone), gone);
  assert.ok(prompt.includes('There are 105; 100 are shown, the ones waiting on something plus the newest others, and 5 older ones were cut:'));
  const seqs = list.map((x) => Number(x.id.slice(2)));
  assert.deepEqual(seqs, [...seqs].sort((a, b) => b - a), 'still newest first');
});

test('with none waiting the 5 oldest are cut', (t) => {
  const s = world(105); t.after(s.close);
  const prompt = buildLeadPrompt(s.db, 'p1', NOW)!;
  const list = listOf(prompt);
  assert.equal(list.length, 100);
  for (const gone of ['N-1', 'N-2', 'N-3', 'N-4', 'N-5']) assert.ok(!list.some((x) => x.id === gone), gone);
  assert.ok(list.some((x) => x.id === 'N-6'));
  assert.ok(prompt.includes('There are 105;') && prompt.includes('5 older ones were cut'));
});

test('with 100 tasks nothing is cut and the old sentence is used', (t) => {
  const s = world(100); t.after(s.close);
  wait(s, 'N-1');
  const prompt = buildLeadPrompt(s.db, 'p1', NOW)!;
  assert.equal(listOf(prompt).length, 100);
  assert.ok(prompt.includes('Open tasks, newest first (100)'));
  assert.ok(!prompt.includes('were cut'));
});

test('two builds with the same now are identical', (t) => {
  const s = world(105); t.after(s.close);
  wait(s, 'N-1');
  assert.equal(buildLeadPrompt(s.db, 'p1', NOW), buildLeadPrompt(s.db, 'p1', NOW));
});
