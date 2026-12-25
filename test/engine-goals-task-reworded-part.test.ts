// A task planned from a part's old wording does not count for the new one, and the owner reads why a part named as finished
// stayed open. Driven with real jobs, as in test/engine-plan-part-reworded.test.ts. Every value here is made up. No model
// and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import type { ClaimedJob, GoalsPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** Longer than the wait between two runs of the product manager. */
const HOUR = 60 * 60_000;
const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });
const entry = (title: string, of: string, goal = 'g1') => ({ title, description: `Build it: ${title}.`, goal, part: of });
const answer = (finished: string[], tasks: object[] = []) => ({ new_tasks: tasks, parts_finished: finished });

/** A running loop with a working product manager, an empty queue and a signed-in owner, with one open goal unless told not to. */
async function world(t: test.TestContext, { goal = true } = {}) {
  const s = setup(); t.after(s.close);
  const c = clock(Date.now()); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), T0);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','tasks','v1','standard','medium','queue_low',1)`).run();
  if (goal) s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(c.now);
  await s.login();
  const add = (items: NewPlanItem[]) => addPlanItems(ctx, 'p1', items, { actor: 'owner', via: 'app' }).ids;
  /** A task that builds this part, merged unless another stage is given. */
  const work = (item: string, stage = 'merged') => {
    const { seq } = one<{ seq: number }>(s.db, "SELECT max(seq) + 1 AS seq FROM tasks WHERE project_id='p1'");
    const id = `N-${seq}`;
    addTask(s.db, id, seq, { stage, checks: [{ cmd: 'test -f built.txt', expect: 'exit0' }] });
    if (stage === 'merged') s.db.prepare('UPDATE tasks SET merged_at=? WHERE id=?').run(c.now, id);
    s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(id, item);
  };
  const reword = async (id: string, body: { text?: string; slice?: number }) => {
    assert.equal((await s.call('PATCH', `/api/plan-items/${id}`, body)).status, 200);
  };
  const claim = (): ClaimedJob => {
    c.tick(HOUR);
    const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
    assert.ok(job, 'a job was handed out');
    return job;
  };
  const finish = (job: ClaimedJob, given: unknown) => finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'ok', answer: given } });
  const state = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM plan_items WHERE id=?', id).state;
  /** The task made with this title: its goal and the part it is linked to. */
  const made = (title: string) => all<{ goal: string | null; part: string | null }>(s.db,
    'SELECT t.goal_id AS goal, l.plan_item_id AS part FROM tasks t LEFT JOIN task_plan_items l ON l.task_id=t.id WHERE t.title=?', title)
    .map((r) => [r.goal, r.part]);
  const changedEvents = () => all<{ text_tech: string; text_plain: string; data: string }>(s.db,
    "SELECT text_tech, text_plain, data FROM events WHERE text_code='pm_part_changed' ORDER BY rowid");
  return { s, add, work, reword, claim, finish, state, made, changedEvents };
}

test('a new task for a part reworded while the product manager worked is made with its goal and no link', async (t) => {
  const w = await world(t);
  const [recipe, other] = w.add([part('See a recipe'), part('Add a recipe')]);
  const job = w.claim();
  await w.reword(recipe, { text: 'See a recipe with photos' });
  w.finish(job, answer([], [entry('Show a recipe', recipe), entry('Write a recipe', other)]));
  assert.deepEqual(w.made('Show a recipe'), [['g1', null]]);
  assert.deepEqual(w.made('Write a recipe'), [['g1', other]]);
});

test('a text changed and put back, and a part moved to another part number, are still linked', async (t) => {
  const w = await world(t);
  const [restored, moved] = w.add([part('See a recipe'), part('Add a recipe')]);
  const job = w.claim();
  await w.reword(restored, { text: 'See a recipe with photos' });
  await w.reword(restored, { text: 'See a recipe' });
  await w.reword(moved, { slice: 3 });
  w.finish(job, answer([], [entry('Show a recipe', restored), entry('Write a recipe', moved)]));
  assert.deepEqual(w.made('Show a recipe'), [['g1', restored]]);
  assert.deepEqual(w.made('Write a recipe'), [['g1', moved]]);
});

test('a part that was not in the list the run was shown gets no link', async (t) => {
  const w = await world(t);
  const [, later] = w.add([part('See a recipe'), part('Share a recipe', 2)]);
  const job = w.claim();
  w.finish(job, answer([], [entry('Send a recipe', later)]));
  assert.deepEqual(w.made('Send a recipe'), [['g1', null]]);
});

test('a stored job without the list of parts links as before', async (t) => {
  const w = await world(t);
  const [recipe] = w.add([part('See a recipe')]);
  const job = w.claim();
  const { parts, ...stored } = JSON.parse(one<{ payload: string }>(w.s.db, 'SELECT payload FROM jobs WHERE id=?', job.id).payload) as GoalsPayload;
  assert.ok(parts);
  w.s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(stored), job.id);
  await w.reword(recipe, { text: 'See a recipe with photos' });
  w.finish(job, answer([], [entry('Show a recipe', recipe)]));
  assert.deepEqual(w.made('Show a recipe'), [['g1', recipe]]);
});

test('without a goal, an entry for a reworded part makes no task and is counted as left out', async (t) => {
  const w = await world(t, { goal: false });
  const [recipe, other] = w.add([part('See a recipe'), part('Add a recipe')]);
  const job = w.claim();
  await w.reword(recipe, { text: 'See a recipe with photos' });
  w.finish(job, answer([], [entry('Show a recipe', recipe, ''), entry('Write a recipe', other, '')]));
  assert.deepEqual(w.made('Show a recipe'), []);
  assert.deepEqual(w.made('Write a recipe'), [[null, other]]);
  assert.equal(JSON.parse(one<{ data: string }>(w.s.db, "SELECT data FROM events WHERE text_code='pm_goals_made'").data).left_out, 1);
});

test('a reworded part named as finished says why it stays open, once, and is done after the next answer', async (t) => {
  const w = await world(t);
  const [recipe] = w.add([part('See a recipe')]);
  w.work(recipe);
  const job = w.claim();
  await w.reword(recipe, { text: 'See a recipe with photos' });
  // The new task for the old wording is not linked, so it does not count as unfinished work of the part.
  w.finish(job, answer([recipe, recipe], [entry('Show a recipe', recipe)]));
  assert.equal(w.state(recipe), 'open');
  const [event, ...more] = w.changedEvents();
  assert.deepEqual(more, []);
  assert.deepEqual(JSON.parse(event.data), { item: recipe });
  assert.equal(event.text_plain, 'A part of your plan was changed while the product manager was looking at it: "See a recipe with photos". It stays open and is looked at again.');
  assert.equal(event.text_tech, `plan item ${recipe} not marked done: its text differs from the one in the job`);
  assert.ok(!event.text_plain.includes(recipe));

  w.s.db.prepare("UPDATE tasks SET stage='dropped' WHERE title='Show a recipe'").run();
  w.work(recipe);
  w.finish(w.claim(), answer([recipe]));
  assert.equal(w.state(recipe), 'done');
  assert.equal(w.changedEvents().length, 1);
});

test('a reworded part that could not be marked done anyway has no such event', async (t) => {
  const w = await world(t);
  const [unfinished, unbuilt, later] = w.add([part('See a recipe'), part('Add a recipe'), part('Share a recipe', 2)]);
  w.work(unfinished); w.work(unfinished, 'held'); w.work(later);
  const job = w.claim();
  for (const id of [unfinished, unbuilt, later]) await w.reword(id, { text: `${id} in other words` });
  w.finish(job, answer([unfinished, unbuilt, later]));
  assert.deepEqual([w.state(unfinished), w.state(unbuilt), w.state(later)], ['open', 'open', 'open']);
  assert.deepEqual(w.changedEvents(), []);
});

test('without the text of the part the sentence is still whole', () => {
  assert.equal(words('pm_part_changed', {}).plain, 'A part of your plan was changed while the product manager was looking at it. It stays open and is looked at again.');
});
