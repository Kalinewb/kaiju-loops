// One task says one status: GET /api/tasks/:id gives the same words as the task's card in GET /api/now.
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
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=4').run();
  seedProject(s.db, machine.machine_id);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  // Notch has a running loop: R-1 first in line, R-2 and R-3 behind it (so R-3 has two ahead); R-4 is kept by the owner.
  addTask(s.db, 'N-1', 1, { priority: 'high' });
  addTask(s.db, 'N-2', 2, { priority: 'medium' });
  addTask(s.db, 'N-3', 3, { priority: 'low' });
  addTask(s.db, 'N-4', 4, { priority: 'critical' });
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-4'").run();
  addTask(s.db, 'N-5', 5, { stage: 'triage' });
  addTask(s.db, 'N-6', 6, { stage: 'building' });
  addTask(s.db, 'N-7', 7, { stage: 'review' });
  addTask(s.db, 'N-8', 8, { stage: 'merging' });
  addTask(s.db, 'N-9', 9, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha='abc1234' WHERE id='N-9'").run(T0 + 30 * MIN);
  // Mill's loop is stopped.
  s.db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES (?,?,?,?,?,?,?)').run('p2', 'M', 'Mill', null, machine.machine_id, 'development', T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','stopped',3,2)").run();
  s.db.prepare('INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('M-1', 'p2', 1, 'Task M-1', '', 'ready', T0, 'high', 'feature', '[{"cmd":"true","expect":"exit0"}]', '[]', T0, T0);
  const sameAsCard = async (id: string) => {
    const board = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
    assert.equal(board.status, 200, JSON.stringify(board.json));
    const card = (board.json as NowAnswer).cards.find((c) => c.id === id);
    assert.ok(card, `${id} has a card on Now`);
    const detail = await s.call('GET', `/api/tasks/${id}`);
    assert.equal(detail.status, 200);
    assert.deepEqual((detail.json as TaskDetail).status, card.status, `${id}: detail and card say the same`);
    return card.status;
  };
  return { ...s, sameAsCard };
}

test('a ready task first in line says its turn, the same on the card and in the detail', async (t) => {
  const s = await seeded(t);
  const w = await s.sameAsCard('N-1');
  assert.doesNotMatch(w.tech, /ahead/);
});

test('a ready task with two ahead says "2 ahead" in both wordings, the same on the card and in the detail', async (t) => {
  const s = await seeded(t);
  const w = await s.sameAsCard('N-3');
  assert.match(w.tech, /2 ahead/);
  assert.match(w.plain, /2 tasks are ahead of it/);
});

test('a ready task whose loop is stopped says that loop is why, the same on the card and in the detail', async (t) => {
  const s = await seeded(t);
  const w = await s.sameAsCard('M-1');
  assert.doesNotMatch(w.tech, /ahead/);
  assert.notEqual(w.plain, (await s.sameAsCard('N-1')).plain);
});

test('a ready task the owner keeps says so, the same on the card and in the detail', async (t) => {
  const s = await seeded(t);
  const w = await s.sameAsCard('N-4');
  assert.deepEqual(w, { tech: words('assign_owner').tech, plain: words('assign_owner').plain });
});

test('building, review and merging say the same on the card and in the detail', async (t) => {
  const s = await seeded(t);
  for (const id of ['N-6', 'N-7', 'N-8']) await s.sameAsCard(id);
});

test('a merged task says the same on the card and in the detail', async (t) => {
  const s = await seeded(t);
  await s.sameAsCard('N-9');
});

test('a task in triage is not on the board, and its detail says it waits to be sorted', async (t) => {
  const s = await seeded(t);
  const board = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
  assert.equal((board.json as NowAnswer).cards.some((c) => c.id === 'N-5'), false);
  const detail = await s.call('GET', '/api/tasks/N-5');
  const w = words('waiting_triage');
  assert.deepEqual((detail.json as TaskDetail).status, { tech: w.tech, plain: w.plain });
});
