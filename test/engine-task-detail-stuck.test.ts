// GET /api/tasks/:id: the detail says why a task is stuck with the same words as its card on the board.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { words } from '../shared/words.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = T0 + 6 * HOUR;
const DAY = T0 - 10 * HOUR;

async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => NOW } }); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  seedProject(s.db, machine.machine_id, {});
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  const detail = async (id: string): Promise<TaskDetail> => {
    const r = await s.call('GET', `/api/tasks/${id}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const card = async (id: string) => {
    const r = await s.call('GET', `/api/now?since=${DAY}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as NowAnswer).cards.find((c) => c.id === id)!;
  };
  return { ...s, detail, card };
}
const since = (db: DatabaseSync, id: string, at: number) => db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(at, id);
const failed = (db: DatabaseSync, id: string, n: number) =>
  db.prepare("INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code, fail_tech, fail_plain) VALUES (?,?,?,?,?,'checks_failed',1,'checks_failed','checks failed','The tests did not pass.')")
    .run(`${id}-a${n}`, id, n, T0, T0 + n);

test('a task five hours in building has the same stuck words in its detail as on its card', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' }); since(s.db, 'N-2', NOW - 5 * HOUR);
  const d = await s.detail('N-2');
  const w = words('stuck_long_stage', { stage: 'building', hours: 5 });
  assert.deepEqual(d.stuck, { tech: w.tech, plain: w.plain });
  assert.deepEqual(d.stuck, (await s.card('N-2')).stuck);
});

test('a ready task that failed the same way twice has the same-failure verdict in its detail', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'ready' });
  failed(s.db, 'N-2', 1); failed(s.db, 'N-2', 2);
  const d = await s.detail('N-2');
  const w = words('stuck_same_failure', { times: 2, fail: 'checks_failed' });
  assert.deepEqual(d.stuck, { tech: w.tech, plain: w.plain });
  assert.deepEqual(d.stuck, (await s.card('N-2')).stuck);
});

test('a task building for ten minutes has no stuck key in its detail', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'building' }); since(s.db, 'N-2', NOW - 10 * MIN);
  assert.equal('stuck' in await s.detail('N-2'), false);
});

test('a merged task has no stuck key in its detail', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare('UPDATE tasks SET merged_at=? WHERE id=?').run(NOW - HOUR, 'N-2');
  failed(s.db, 'N-2', 1); failed(s.db, 'N-2', 2);
  assert.equal('stuck' in await s.detail('N-2'), false);
});
