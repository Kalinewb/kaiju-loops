// The product manager judges the parts of the plan as they read when its job was made. A part reworded while it worked is
// not marked done from the old wording. Driven with real jobs, and a clock that starts at the real time, as in
// test/engine-plan-part-done.test.ts. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import type { ClaimedJob, GoalsPayload } from '../shared/runner-api.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** Longer than the wait between two runs of the product manager. */
const HOUR = 60 * 60_000;
const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });
const entry = (title: string) => ({ title, description: `Build it: ${title}.`, goal: 'g1', part: '' });
const answer = (finished: string[], tasks: object[] = []) => ({ new_tasks: tasks, parts_finished: finished });

/** A running loop with a working product manager, one open goal, an empty queue and a signed-in owner. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(Date.now()); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), T0);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(c.now);
  await s.login();
  const add = (items: NewPlanItem[]) => addPlanItems(ctx, 'p1', items, { actor: 'owner', via: 'app' }).ids;
  let seq = 1;
  /** A merged task that builds this part. */
  const work = (item: string) => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { stage: 'merged' });
    s.db.prepare('UPDATE tasks SET merged_at=? WHERE id=?').run(c.now, id);
    s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(id, item);
  };
  const state = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM plan_items WHERE id=?', id).state;
  const reword = async (id: string, body: { text?: string; slice?: number }) => {
    assert.equal((await s.call('PATCH', `/api/plan-items/${id}`, body)).status, 200);
  };
  const claim = (): ClaimedJob => {
    c.tick(HOUR);
    const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
    assert.ok(job, 'a job was handed out');
    return job;
  };
  const payload = (job: ClaimedJob) => job.payload as unknown as GoalsPayload;
  const finish = (job: ClaimedJob, given: unknown) => finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'ok', answer: given } });
  const doneEvents = () => all<{ data: string }>(s.db, "SELECT data FROM events WHERE text_code='pm_part_done' ORDER BY rowid").map((e) => JSON.parse(e.data).item);
  const undoLines = (id: string) => all(s.db, "SELECT 1 FROM changes WHERE table_name='plan_item_state' AND row_id=?", id);
  return { s, add, work, state, reword, claim, payload, finish, doneEvents, undoLines };
}

test('a part reworded while the product manager worked stays open, and is judged again with its new text', async (t) => {
  const w = await world(t);
  const [recipe, other] = w.add([part('See a recipe'), part('Add a recipe')]);
  w.work(recipe); w.work(other);
  const job = w.claim();
  assert.deepEqual(w.payload(job).parts, [{ id: recipe, text: 'See a recipe' }, { id: other, text: 'Add a recipe' }]);

  await w.reword(recipe, { text: 'See a recipe with photos' });
  w.finish(job, answer([recipe, other], [entry('Show more recipes')]));
  assert.deepEqual([w.state(recipe), w.state(other)], ['open', 'done']);
  assert.deepEqual(w.undoLines(recipe), []);
  assert.deepEqual(w.doneEvents(), [other]);
  assert.equal(all(w.s.db, "SELECT 1 FROM tasks WHERE title='Show more recipes'").length, 1);

  w.s.db.prepare("UPDATE tasks SET stage='merged', checks=?, merged_at=? WHERE title='Show more recipes'")
    .run(JSON.stringify([{ cmd: 'test -f built.txt', expect: 'exit0' }]), Date.now());
  const next = w.claim();
  assert.deepEqual(w.payload(next).parts, [{ id: recipe, text: 'See a recipe with photos' }]);
  w.finish(next, answer([recipe]));
  assert.equal(w.state(recipe), 'done');
});

test('a text changed and put back counts as the same, and so does a part moved to another part number', async (t) => {
  const w = await world(t);
  const [restored, moved] = w.add([part('See a recipe'), part('Add a recipe')]);
  w.work(restored); w.work(moved);
  const job = w.claim();
  await w.reword(restored, { text: 'See a recipe with photos' });
  await w.reword(restored, { text: 'See a recipe' });
  await w.reword(moved, { slice: 3 });
  w.finish(job, answer([restored, moved]));
  assert.deepEqual([w.state(restored), w.state(moved)], ['done', 'done']);
});

test('a part that was not shown, because it is for later, is passed over', async (t) => {
  const w = await world(t);
  const [now, later] = w.add([part('See a recipe'), part('Share a recipe', 2)]);
  w.work(later);
  const job = w.claim();
  assert.deepEqual(w.payload(job).parts, [{ id: now, text: 'See a recipe' }]);
  w.finish(job, answer([later]));
  assert.equal(w.state(later), 'open');
  assert.deepEqual(w.doneEvents(), []);
});

for (const [name, kept] of [['no list', undefined], ['a text', 'See a recipe'], ['a number', 5], ['null', null]] as const) {
  test(`a stored job with ${name} in place of the parts marks the part done as before`, async (t) => {
    const w = await world(t);
    const [id] = w.add([part('See a recipe')]);
    w.work(id);
    const job = w.claim();
    const stored = JSON.parse(one<{ payload: string }>(w.s.db, 'SELECT payload FROM jobs WHERE id=?', job.id).payload);
    w.s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify({ ...stored, parts: kept }), job.id);
    await w.reword(id, { text: 'See a recipe with photos' });
    w.finish(job, answer([id]));
    assert.equal(w.state(id), 'done');
  });
}

test('a project without open parts keeps no list of parts in its job', async (t) => {
  const w = await world(t);
  w.add([{ kind: 'promise', text: 'Nothing is lost', askedBy: 'ai' }]);
  assert.ok(!('parts' in w.payload(w.claim())));
});
