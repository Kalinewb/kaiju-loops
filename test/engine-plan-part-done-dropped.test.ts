// A part of the plan marked done says how many of its linked tasks were dropped and never built, so that "done" does not
// hide a missing piece. Driven directly. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { GOALS_PARTS_SCHEMA, applyGoals } from '../server/engine/roles/goals.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const part = (text: string): NewPlanItem => ({ kind: 'part', text, slice: 1, askedBy: 'ai' });
const DONE = 'A part of your plan is done: "See a recipe". The work planned for it has been merged';
const ADD = 'If something is missing, press "Add to the plan" on Plan.';
const tech = (id: string) => `plan item ${id} marked done: its linked tasks are merged and none is unfinished`;

/** One project with a product manager and one open goal. N-1 is merged and builds no part. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(Date.now()); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(T0);
  const add = (...texts: string[]) => addPlanItems(ctx, 'p1', texts.map(part), { actor: 'owner', via: 'app' }).ids;
  let seq = 1;
  /** A task that builds this item: `merged` of them merged, `dropped` of them dropped. */
  const work = (item: string, merged: number, dropped: number) => {
    for (let i = 0; i < merged + dropped; i++) {
      const id = `N-${++seq}`;
      addTask(s.db, id, seq, { stage: i < merged ? 'merged' : 'dropped' });
      if (i < merged) s.db.prepare('UPDATE tasks SET merged_at=? WHERE id=?').run(c.now, id);
      s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(id, item);
    }
  };
  const state = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM plan_items WHERE id=?', id).state;
  const finish = (ids: string[]) => assert.ok(applyGoals(ctx, 'p1', { new_tasks: [], parts_finished: ids }, { personId: 'pm1', schema: GOALS_PARTS_SCHEMA }).ok);
  const events = () => all<{ text_tech: string; text_plain: string; data: string }>(s.db,
    "SELECT text_tech, text_plain, data FROM events WHERE project_id='p1' AND text_code='pm_part_done' ORDER BY rowid");
  return { s, add, work, state, finish, events };
}

for (const [n, except, linked] of [
  [1, '1 task that was dropped and never built', '1 linked task was dropped'],
  [2, '2 tasks that were dropped and never built', '2 linked tasks were dropped'],
] as const) {
  test(`a part finished with ${n} dropped says so in both wordings`, (t) => {
    const w = world(t);
    const [id] = w.add('See a recipe');
    w.work(id, 1, n);
    w.finish([id]);
    assert.equal(w.state(id), 'done');
    const [event, ...more] = w.events();
    assert.deepEqual(more, []);
    assert.equal(event.text_plain, `${DONE}, except ${except}. ${ADD}`);
    assert.equal(event.text_tech, `${tech(id)}; ${linked}`);
    assert.deepEqual(JSON.parse(event.data), { item: id });
  });
}

test('a part finished with nothing dropped reads as before', (t) => {
  const w = world(t);
  const [id] = w.add('See a recipe');
  w.work(id, 2, 0);
  w.finish([id]);
  const [event] = w.events();
  assert.deepEqual([event.text_tech, event.text_plain], [tech(id), `${DONE}.`]);
});

test('a dropped task of another part is not counted', (t) => {
  const w = world(t);
  const [id, other] = w.add('See a recipe', 'Print a recipe');
  w.work(id, 1, 0);
  w.work(other, 0, 3);
  w.finish([id]);
  assert.deepEqual(w.events().map((e) => [e.text_tech, e.text_plain]), [[tech(id), `${DONE}.`]]);
});

test('two parts finished by one answer each get their own number', (t) => {
  const w = world(t);
  const [first, second] = w.add('See a recipe', 'Print a recipe');
  w.work(first, 1, 1);
  w.work(second, 1, 2);
  w.finish([first, second]);
  assert.deepEqual(w.events().map((e) => [JSON.parse(e.data).item, e.text_tech]), [
    [first, `${tech(first)}; 1 linked task was dropped`],
    [second, `${tech(second)}; 2 linked tasks were dropped`],
  ]);
  assert.match(w.events()[0].text_plain, /except 1 task that was dropped/);
  assert.match(w.events()[1].text_plain, /except 2 tasks that were dropped/);
});

test('no number, 0 or a text in its place gives the sentences without it', () => {
  for (const dropped of [undefined, 0, '2', 'some', Number.NaN, null]) {
    const text = words('pm_part_done', { id: 'item-1', part: 'See a recipe', ...(dropped === undefined ? {} : { dropped: dropped as never }) });
    assert.deepEqual([text.tech, text.plain], [tech('item-1'), `${DONE}.`], String(dropped));
  }
});

test('the plain sentence has no id and is one of the moves on Now', async (t) => {
  const w = world(t);
  const [id] = w.add('See a recipe');
  w.work(id, 1, 1);
  w.finish([id]);
  const [event] = w.events();
  assert.ok(!event.text_plain.includes(id));
  await w.s.login();
  const now = await w.s.call('GET', '/api/now?since=0');
  assert.equal(now.status, 200, JSON.stringify(now.json));
  assert.ok(now.json.moves.some((m: { text: { plain: string } }) => m.text.plain.endsWith(event.text_plain)), JSON.stringify(now.json.moves));
});
