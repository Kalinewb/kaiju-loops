// How far each open part of a plan has got, as the list of its items says it: counted from the tasks linked to the part.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { PlanItem } from '../shared/plan.ts';
import { addTask, all, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const LIST = '/api/projects/p1/plan-items';

async function start(t: TestContext) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  await s.login();
  const add = async (text: string, kind = 'part'): Promise<string> => {
    const r = await s.call('POST', LIST, { kind, text, ...(kind === 'part' ? { slice: 1 } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.id;
  };
  let seq = 1;
  /** One task for each stage, linked to the item. */
  const link = (item: string, ...stages: string[]) => {
    for (const stage of stages) {
      const id = `N-${++seq}`;
      addTask(s.db, id, seq, { stage });
      s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(id, item);
    }
  };
  const find = async (id: string): Promise<PlanItem> => {
    const { items, dropped } = (await s.call('GET', LIST)).json as { items: PlanItem[]; dropped: PlanItem[] };
    return [...items, ...dropped].find((i) => i.id === id)!;
  };
  const state = (id: string, to: string) => s.db.prepare('UPDATE plan_items SET state=? WHERE id=?').run(to, id);
  return { ...s, add, link, find, state };
}

test('a part says how many of its tasks are merged, without the dropped ones', async (t) => {
  const s = await start(t);
  const part = await s.add('Sign in');
  s.link(part, 'merged', 'ready', 'triage', 'dropped');
  assert.deepEqual((await s.find(part)).progress, { tech: '1/3 tasks merged', plain: '1 of 3 tasks merged' });
});

test('one task is worded in the singular', async (t) => {
  const s = await start(t);
  const part = await s.add('Sign in');
  s.link(part, 'ready');
  assert.equal((await s.find(part)).progress!.plain, '0 of 1 task merged');
});

test('with every task merged and the part still open, it says what is left to happen', async (t) => {
  const s = await start(t);
  const part = await s.add('Sign in');
  s.link(part, 'merged', 'merged', 'merged', 'dropped');
  assert.deepEqual((await s.find(part)).progress, {
    tech: '3/3 tasks merged. Marked done once the product manager finds nothing missing',
    plain: '3 of 3 tasks merged. It is marked done once the product manager finds nothing missing.',
  });
});

test('a part without counted tasks, a promise, a done part and a dropped part have no progress', async (t) => {
  const s = await start(t);
  const none = await s.add('No task');
  const onlyDropped = await s.add('Only dropped tasks');
  const promise = await s.add('Never loses a note', 'promise');
  const done = await s.add('Done part');
  const dropped = await s.add('Dropped part');
  s.link(onlyDropped, 'dropped', 'dropped');
  s.link(promise, 'merged');
  s.link(done, 'merged');
  s.link(dropped, 'merged');
  s.state(done, 'done');
  s.state(dropped, 'dropped');
  for (const id of [none, onlyDropped, promise, done, dropped]) assert.equal('progress' in (await s.find(id)), false, id);
});

test('tasks of another part do not count', async (t) => {
  const s = await start(t);
  const a = await s.add('A');
  const b = await s.add('B');
  s.link(a, 'ready');
  s.link(b, 'merged', 'merged');
  assert.equal((await s.find(a)).progress!.plain, '0 of 1 task merged');
});

test('reading writes nothing', async (t) => {
  const s = await start(t);
  const part = await s.add('Sign in');
  s.link(part, 'merged', 'ready');
  const stored = () => ['plan_items', 'tasks', 'task_plan_items', 'changes', 'events'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`));
  const before = stored();
  await s.find(part);
  assert.deepEqual(stored(), before);
});
