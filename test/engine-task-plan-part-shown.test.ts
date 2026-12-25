// GET /api/tasks/:id: a task that is linked to a part of the plan says which one, in both wordings.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { PLAN_ITEM_TEXT_MAX } from '../shared/plan.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function server(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  seedProject(s.db, joinMachine(s.db).machine_id);
  const read = async (id = 'N-1'): Promise<TaskDetail> => {
    const r = await s.call('GET', `/api/tasks/${id}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const send = async (method: string, path: string, body?: unknown) => {
    const r = await s.call(method, path, body);
    assert.ok(r.status < 300, `${path}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  /** Adds a part to the plan and links the task to it, as planning from the goals does. */
  const link = async (text: string, task = 'N-1'): Promise<string> => {
    const { id } = await send('POST', '/api/projects/p1/plan-items', { kind: 'part', text, slice: 2 });
    s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(task, id);
    return id;
  };
  return { ...s, read, send, link };
}

test('a linked task says which part it builds, in both wordings', async (t) => {
  const s = await server(t);
  const id = await s.link('Write a note');
  const { part } = await s.read();
  assert.equal(part!.plain, 'This builds a part of your plan: "Write a note".');
  assert.ok(part!.tech.includes(id), part!.tech);
  assert.match(part!.tech, /part 2 of the plan.*"Write a note"/);
});

test('a task without a link has no part', async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2);
  await s.link('Write a note');
  assert.equal('part' in (await s.read('N-2')), false);
});

test('a link to a part of another project\'s plan is not shown', async (t) => {
  const s = await server(t);
  const id = await s.link('Write a note');
  s.db.prepare("INSERT INTO projects (id, key, name, repo_url, created_at) VALUES ('p2','O','Other','x',0)").run();
  s.db.prepare("UPDATE plan_items SET project_id='p2' WHERE id=?").run(id);
  assert.equal('part' in (await s.read()), false);
});

test('a dropped part says so, and opening it again brings the first sentence back', async (t) => {
  const s = await server(t);
  const id = await s.link('Write a note');
  await s.send('POST', `/api/plan-items/${id}/drop`);
  const dropped = (await s.read()).part!;
  assert.equal(dropped.plain, 'This was planned for "Write a note", which was dropped from the plan.');
  assert.ok(dropped.tech.includes(id), dropped.tech);
  assert.match(dropped.tech, /part 2 of the plan, dropped/);
  await s.send('POST', `/api/plan-items/${id}/open`);
  assert.equal((await s.read()).part!.plain, 'This builds a part of your plan: "Write a note".');
});

test('a reworded part shows its new text at the next read', async (t) => {
  const s = await server(t);
  const id = await s.link('Write a note');
  await s.send('PATCH', `/api/plan-items/${id}`, { text: 'Write a long note' });
  assert.equal((await s.read()).part!.plain, 'This builds a part of your plan: "Write a long note".');
});

test('a merged task and a dropped task still have it', async (t) => {
  const s = await server(t);
  await s.link('Write a note');
  for (const stage of ['merged', 'dropped']) {
    s.db.prepare("UPDATE tasks SET stage=? WHERE id='N-1'").run(stage);
    assert.equal((await s.read()).part?.plain, 'This builds a part of your plan: "Write a note".', stage);
  }
});

test('a text with quotes and one of the greatest length still give a whole sentence', async (t) => {
  const s = await server(t);
  const long = 'a'.repeat(PLAN_ITEM_TEXT_MAX);
  addTask(s.db, 'N-2', 2);
  await s.link('Add a "Save" button');
  await s.link(long, 'N-2');
  assert.equal((await s.read()).part!.plain, 'This builds a part of your plan: "Add a "Save" button".');
  assert.equal((await s.read('N-2')).part!.plain, `This builds a part of your plan: "${long}".`);
});

test('without a text both sentences are still whole', () => {
  assert.equal(words('task_plan_part').plain, 'This builds a part of your plan.');
  assert.equal(words('task_plan_part_dropped').plain, 'This was planned for a part of your plan, which was dropped from the plan.');
});
