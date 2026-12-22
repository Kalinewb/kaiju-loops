// A card's detail offers Start (canStart) only when the start route would accept it: held by the owner's Stop alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readTaskDetail } from '../server/routes/tasks.ts';
import { stoppedByOwner } from '../server/routes/task-start.ts';
import { T0, addTask, joinMachine, makeCtx, clock, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  const ctx = makeCtx(s.db, clock(T0));
  const wait = (task: string, cause: string, n: number) =>
    s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, started_at) VALUES (?,?,'p1','held',?,?,?,?)")
      .run(`ph-${task}-${n}`, task, cause, cause, 'Waiting.', T0 + n);
  const detail = (id: string) => readTaskDetail(ctx, id)!;
  return { ...s, ctx, wait, detail };
}

test('a task held by the owner\'s Stop has canStart, and stoppedByOwner is true', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'held' }); s.wait('N-2', 'held_stopped', 1);
  assert.equal(s.detail('N-2').canStart, true);
  assert.equal(stoppedByOwner(s.db, 'N-2'), true);
});

test('the key is absent for a task held for its OK, held with a question, held_stopped with a second open wait, and a ready task', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'held' }); s.wait('N-2', 'held_for_ok', 1);
  addTask(s.db, 'N-3', 3, { stage: 'held' }); s.wait('N-3', 'held', 1);
  addTask(s.db, 'N-4', 4, { stage: 'held' }); s.wait('N-4', 'held_stopped', 1); s.wait('N-4', 'held_for_ok', 2);
  for (const id of ['N-1', 'N-2', 'N-3', 'N-4']) {
    assert.equal('canStart' in s.detail(id), false, id);
    assert.equal(stoppedByOwner(s.db, id), false, id);
  }
  assert.equal(stoppedByOwner(s.db, 'N-404'), false);
});

test('the start route agrees: a task held for its OK is refused with 409', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2, { stage: 'held' }); s.wait('N-2', 'held_for_ok', 1);
  const r = await s.call('POST', '/api/tasks/N-2/start', {});
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'start_task_not_stopped');
});
