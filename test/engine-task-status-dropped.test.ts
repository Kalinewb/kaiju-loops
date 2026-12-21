// A dropped task's status is a word code with both wordings; held and dropped details say the same as the words; a recorded cause is said alike in the detail and on the card.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const NOW = T0 + 60 * MIN;

async function seeded(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  return s;
}
const detailStatus = async (s: Awaited<ReturnType<typeof seeded>>, id: string) => {
  const r = await s.call('GET', `/api/tasks/${id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return (r.json as TaskDetail).status;
};

test('a dropped task says the dropped words in both wordings', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-2', 2, { stage: 'dropped' });
  const w = words('status_dropped');
  assert.equal(w.code, 'status_dropped');
  assert.equal(w.tech, 'dropped');
  assert.equal(w.plain, 'This task was dropped. Nothing will be built for it.');
  const got = await detailStatus(s, 'N-2');
  assert.equal(got.tech, w.tech);
  assert.equal(got.plain, w.plain);
});

test('the plain text of a dropped task has no id, command or model name', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-2', 2, { stage: 'dropped' });
  const { plain } = await detailStatus(s, 'N-2');
  assert.doesNotMatch(plain, /\bN-\d+\b/);
  assert.doesNotMatch(plain, /npm|node |git |sh -c|\/|--/);
  assert.doesNotMatch(plain, /claude|gpt|gemini|sonnet|opus|haiku|codex|llama/i);
});

test('a held task says the held words', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-3', 3, { stage: 'held' });
  const w = words('held');
  assert.deepEqual(await detailStatus(s, 'N-3'), { tech: w.tech, plain: w.plain });
});

test('a ready task with a recorded cause says that cause, the same in its detail and on its card', async (t) => {
  const s = await seeded(t);
  addTask(s.db, 'N-4', 4);
  const w = words('waiting_limit');
  s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES ('ph-1','N-4','p1','waiting_limit',?,?,?,?)").run(w.code, w.tech, w.plain, T0 + 10 * MIN);
  const board = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
  assert.equal(board.status, 200, JSON.stringify(board.json));
  const card = (board.json as NowAnswer).cards.find((c) => c.id === 'N-4');
  assert.ok(card, 'N-4 has a card on Now');
  const detail = await detailStatus(s, 'N-4');
  assert.ok(detail.tech.startsWith(w.tech), detail.tech);
  assert.ok(detail.plain.startsWith(w.plain), detail.plain);
  assert.deepEqual(card.status, detail);
});
