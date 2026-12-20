// The Plan's routes on the real app: with a login a goal, a queued task and an idea are listed, a move is undone through
// /api/undo, a change tells the open screens, and without a login every one of them is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addTask, joinMachine, one, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { Hub } from '../server/stream.ts';

function seeded(hub = new Hub()) {
  const s = setup({ app: { hub } });
  seedProject(s.db, joinMachine(s.db).machine_id);
  addTask(s.db, 'N-2', 2, { priority: 'high' });
  s.db.prepare('INSERT INTO ideas (id, project_id, text, created_at) VALUES (?,?,?,?)').run('i1', 'p1', 'Team presets', T0);
  return s;
}

test('on the real app a login lists the goals, the queue and the ideas', async (t) => {
  const s = seeded(); t.after(s.close);
  await s.login();
  const added = await s.call('POST', '/api/goals', { title: 'Live board', project: 'N' });
  assert.equal(added.status, 201, JSON.stringify(added.json));

  const plan = await s.call('GET', '/api/plan');
  assert.equal(plan.status, 200, JSON.stringify(plan.json));
  assert.deepEqual(plan.json.goals.map((g: { id: string; title: string; project: string }) => [g.id, g.title, g.project]), [[added.json.id, 'Live board', 'Notch']]);
  assert.deepEqual(plan.json.ideas.map((i: { id: string; text: string; state: string }) => [i.id, i.text, i.state]), [['i1', 'Team presets', 'new']]);
  assert.deepEqual(plan.json.projects, [{ id: 'p1', name: 'Notch' }]);

  const queue = await s.call('GET', '/api/queue');
  assert.equal(queue.status, 200, JSON.stringify(queue.json));
  assert.deepEqual(queue.json.tasks.map((x: { id: string }) => x.id), ['N-2', 'N-1']);
});

test('on the real app a move is undone through /api/undo and the screens are told', async (t) => {
  const hub = new Hub();
  const s = seeded(hub); t.after(s.close);
  await s.login();
  const a = (await s.call('POST', '/api/goals', { title: 'A' })).json.id as string;
  const b = (await s.call('POST', '/api/goals', { title: 'B' })).json.id as string;
  const order = async () => (await s.call('GET', '/api/plan')).json.goals.map((g: { title: string }) => g.title);
  assert.deepEqual(await order(), ['A', 'B']);

  const seen: string[] = [];
  const stop = hub.subscribe((e) => { seen.push(e.message.topic); });
  const moved = await s.call('POST', `/api/goals/${b}/move`, { dir: 'up' });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  assert.deepEqual(await order(), ['B', 'A']);
  assert.ok(moved.json.changeId, 'the move names its undo line');
  assert.equal(moved.headers.get('x-change-id'), moved.json.changeId);
  assert.deepEqual(seen, ['plan']);

  const undone = await s.call('POST', `/api/undo/${moved.json.changeId}`, {});
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await order(), ['A', 'B']);
  assert.equal(one<{ n: number }>(s.db, "SELECT count(*) AS n FROM goals WHERE id IN (?,?)", a, b).n, 2);
  assert.deepEqual(seen, ['plan', 'plan'], 'the Undo tells the screens too');
  stop();
});

test('on the real app "Top" and "Drop" change the data and can be undone', async (t) => {
  const s = seeded(); t.after(s.close);
  await s.login();
  const top = await s.call('POST', '/api/tasks/N-1/top', {});
  assert.equal(top.status, 200, JSON.stringify(top.json));
  // N-2 has the higher priority, so the pin does not take N-1 past it, and the answer says so.
  assert.equal(top.json.note.code, 'task_top_of_group');
  assert.equal(one<{ queue_pin: number }>(s.db, "SELECT queue_pin FROM tasks WHERE id='N-1'").queue_pin > 0, true);
  await s.call('POST', `/api/undo/${top.json.changeId}`, {});
  assert.equal(one<{ queue_pin: number }>(s.db, "SELECT queue_pin FROM tasks WHERE id='N-1'").queue_pin, 0);

  const dropped = await s.call('POST', '/api/ideas/i1/drop', {});
  assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
  assert.deepEqual((await s.call('GET', '/api/plan')).json.ideas, []);
  await s.call('POST', `/api/undo/${dropped.json.changeId}`, {});
  assert.deepEqual((await s.call('GET', '/api/plan')).json.ideas.map((i: { id: string }) => i.id), ['i1']);
});

test('on the real app a request without a login is refused, and the routes sit before the catch-all', async (t) => {
  const s = seeded(); t.after(s.close);
  for (const [method, path] of [
    ['GET', '/api/plan'], ['GET', '/api/queue'], ['POST', '/api/goals'], ['POST', '/api/goals/g/move'],
    ['POST', '/api/tasks/N-1/top'], ['POST', '/api/ideas/i1/shape'], ['POST', '/api/ideas/i1/drop'],
  ] as const) {
    const r = await s.call(method, path, method === 'POST' ? {} : undefined);
    assert.equal(r.status, 401, `${method} ${path}: ${JSON.stringify(r.json)}`);
  }
  assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM goals').n, 0);
  await s.login();
  assert.equal((await s.call('GET', '/api/plan')).status, 200, 'not the catch-all 404');
});
