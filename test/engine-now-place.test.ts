// GET /api/now: a ready card says how many tasks of its own project the loop takes before it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import type { NowAnswer } from '../shared/now.ts';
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
  // The first project: A-1 is the most urgent, then A-2, then A-3; A-4 is kept by the owner.
  addTask(s.db, 'N-1', 1, { priority: 'high' });
  addTask(s.db, 'N-2', 2, { priority: 'medium' });
  addTask(s.db, 'N-3', 3, { priority: 'low' });
  addTask(s.db, 'N-4', 4, { priority: 'critical' });
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-4'").run();
  // The second project.
  s.db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES (?,?,?,?,?,?,?)').run('p2', 'M', 'Mill', null, machine.machine_id, 'development', T0);
  s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
  for (const [id, seq, priority] of [['M-1', 1, 'high'], ['M-2', 2, 'low']] as const) {
    s.db.prepare('INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, 'p2', seq, `Task ${id}`, '', 'ready', T0, priority, 'feature', '[{"cmd":"true","expect":"exit0"}]', '[]', T0, T0);
  }
  const now = async (): Promise<NowAnswer> => {
    const r = await s.call('GET', `/api/now?since=${T0 - 600 * MIN}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const status = (a: NowAnswer, id: string) => a.cards.find((c) => c.id === id)!.status;
  return { ...s, now, status };
}

const FIRST = { tech: 'waiting to start · for 1 h 0 min', plain: 'Waiting for its turn. For 1 hour so far.' };

test('the 2nd and 3rd ready card of a project say 1 and 2 ahead, in both wordings', async (t) => {
  const s = await seeded(t);
  const a = await s.now();
  assert.deepEqual(s.status(a, 'N-2'), { tech: 'waiting to start · 1 ahead · for 1 h 0 min', plain: 'Waiting for its turn: 1 task is ahead of it. For 1 hour so far.' });
  assert.deepEqual(s.status(a, 'N-3'), { tech: 'waiting to start · 2 ahead · for 1 h 0 min', plain: 'Waiting for its turn: 2 tasks are ahead of it. For 1 hour so far.' });
});

test('the first card of each project says nothing about others ahead, and a project does not count another', async (t) => {
  const s = await seeded(t);
  const a = await s.now();
  assert.deepEqual(s.status(a, 'N-1'), FIRST);
  assert.deepEqual(s.status(a, 'M-1'), FIRST);
  assert.deepEqual(s.status(a, 'M-2'), { tech: 'waiting to start · 1 ahead · for 1 h 0 min', plain: 'Waiting for its turn: 1 task is ahead of it. For 1 hour so far.' });
});

test('a task the owner keeps is not counted and keeps its own words', async (t) => {
  const s = await seeded(t);
  const a = await s.now();
  assert.equal(s.status(a, 'N-4').plain.trim() !== '', true);
  assert.doesNotMatch(s.status(a, 'N-4').tech, /ahead/);
  // N-4 is the most urgent, yet N-1 still has nothing ahead of it and N-3 counts only N-1 and N-2.
  assert.doesNotMatch(s.status(a, 'N-1').plain, /ahead/);
  assert.match(s.status(a, 'N-3').tech, /2 ahead/);
});

test('a ready card with a recorded cause other than waiting for its turn keeps its own text', async (t) => {
  const s = await seeded(t);
  setPhase(s.db, { id: 'N-3', project_id: 'p1' }, { phase: 'waiting_slot', cause: { code: 'waiting_slot', params: {} } }, NOW - 5 * MIN);
  const a = await s.now();
  const w = s.status(a, 'N-3');
  assert.doesNotMatch(w.tech, /ahead/);
  assert.doesNotMatch(w.plain, /ahead/);
  assert.match(w.tech, /for 5 min/);
  assert.notEqual(w.plain, '');
});
