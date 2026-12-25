// The product manager names the parts of the plan that are finished, and the engine checks each against its linked tasks
// before it marks it done. Driven directly, with a clock that starts at the real time, because the undo log, which says when
// a part was opened again, is stamped with the real time. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hideResult } from '../runner/hide-report.ts';
import { undo } from '../server/changes.ts';
import { claimWork } from '../server/engine/claim.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import { GOALS_PARTS_SCHEMA, GOALS_SCHEMA, applyGoals, buildGoalsPrompt } from '../server/engine/roles/goals.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import type { ClaimedJob, GoalsPayload, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });
const promise = (text: string): NewPlanItem => ({ kind: 'promise', text, askedBy: 'ai' });
const entry = (title: string, item = '') => ({ title, description: `Build it: ${title}.`, goal: 'g1', part: item });
const answer = (finished: string[], tasks: object[] = []) => ({ new_tasks: tasks, parts_finished: finished });

/** A running loop with a working product manager, one open goal and an empty queue (N-1 is merged). p2 is another project. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(Date.now()); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','OT','Other',?)").run(T0);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(c.now);
  const add = (items: NewPlanItem[], project = 'p1') => addPlanItems(ctx, project, items, { actor: 'owner', via: 'app' }).ids;
  let seq = 1;
  /** A task of p1 that builds this item, in this stage. A merged one was merged at the clock's time. */
  const work = (item: string, stage = 'merged') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { stage });
    if (stage === 'merged') s.db.prepare('UPDATE tasks SET merged_at=? WHERE id=?').run(c.now, id);
    s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(id, item);
    return id;
  };
  const state = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM plan_items WHERE id=?', id).state;
  const apply = (raw: unknown) => applyGoals(ctx, 'p1', raw, { personId: 'pm1', schema: GOALS_PARTS_SCHEMA });
  const events = () => all<{ text_tech: string; text_plain: string; actor_id: string; data: string }>(s.db,
    "SELECT text_tech, text_plain, actor_id, data FROM events WHERE project_id='p1' AND text_code='pm_part_done' ORDER BY rowid");
  const lines = (id: string) => all<{ id: string; actor: string; via: string; before: string; after: string }>(s.db,
    "SELECT id, actor, via, before, after FROM changes WHERE table_name='plan_item_state' AND row_id=? ORDER BY rowid", id);
  const claim = (): ClaimedJob => {
    const job = claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
    assert.ok(job, 'a job was handed out');
    return job;
  };
  const finish = (job: ClaimedJob, given: unknown) => finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'ok', answer: given } });
  return { s, c, ctx, add, work, state, apply, events, lines, claim, finish };
}

const dataOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('\n{\n') + 1));

test('the shape and the prompt ask for finished parts, and say how far each part is', (t) => {
  const w = world(t);
  const [built, untouched, abandoned] = w.add([part('See a recipe'), part('Add a recipe'), part('Print a recipe')]);
  w.work(built); w.work(built); w.work(built, 'building'); w.work(built, 'dropped');
  w.work(abandoned, 'dropped');
  const schema = GOALS_PARTS_SCHEMA as any;
  assert.deepEqual(schema.required, ['new_tasks', 'parts_finished']);
  assert.deepEqual([schema.properties.parts_finished.type, schema.properties.parts_finished.items], ['array', { type: 'string' }]);
  assert.deepEqual((GOALS_SCHEMA as any).required, ['new_tasks']);

  const prompt = buildGoalsPrompt(w.s.db, 'p1')!;
  assert.match(prompt, /\n- Name in `parts_finished` /);
  assert.deepEqual(dataOf(prompt).plan.parts_to_build_now, [
    { id: built, text: 'See a recipe', asked_by: 'ai', tasks_merged: 2, tasks_not_finished: 1 },
    { id: untouched, text: 'Add a recipe', asked_by: 'ai' },
    { id: abandoned, text: 'Print a recipe', asked_by: 'ai', tasks_merged: 0, tasks_not_finished: 0 },
  ]);
});

test('a plan without open parts is not asked about finished ones', (t) => {
  const w = world(t);
  w.add([promise('Nothing is lost')]);
  assert.doesNotMatch(buildGoalsPrompt(w.s.db, 'p1')!, /parts_finished/);
});

test('a part with merged work and nothing unfinished becomes done, with one event and one line in the undo log', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  w.work(id); w.work(id, 'dropped');
  w.ctx.seen.length = 0;
  // Named twice, and with space around it: it is one part.
  assert.ok(w.apply(answer([id, ` ${id} `])).ok);
  assert.equal(w.state(id), 'done');
  assert.ok(w.ctx.seen.some((m) => m.topic === 'plan' && m.project === 'N'), 'the Plan screens are told');

  const [event, ...more] = w.events();
  assert.deepEqual(more, []);
  const text = words('pm_part_done', { id, part: 'See a recipe', dropped: 1 });
  assert.deepEqual([event.text_tech, event.text_plain, event.actor_id, JSON.parse(event.data)], [text.tech, text.plain, 'pm1', { item: id }]);
  assert.ok(text.tech.includes(id));
  assert.ok(text.plain.includes('"See a recipe"') && !text.plain.includes(id));

  const [line, ...others] = w.lines(id);
  assert.deepEqual(others, []);
  assert.deepEqual([line.actor, line.via, JSON.parse(line.before), JSON.parse(line.after)], ['system', 'engine', { state: 'open' }, { state: 'done' }]);
});

test('Undo opens the part again, and it is done again only after another of its tasks was merged', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  w.work(id);
  assert.ok(w.apply(answer([id])).ok);
  // Merged after the part was marked done, but before it was opened again.
  w.work(id);
  undo(w.s.db, w.lines(id)[0].id);
  assert.equal(w.state(id), 'open');

  assert.ok(w.apply(answer([id])).ok);
  assert.equal(w.state(id), 'open');
  assert.equal(w.events().length, 1);

  w.c.now = Date.now() + 60_000;
  w.work(id);
  assert.ok(w.apply(answer([id])).ok);
  assert.equal(w.state(id), 'done');
  assert.equal(w.events().length, 2);
});

test('a part the owner opened again with its button is not closed by the same work', async (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  w.work(id);
  assert.ok(w.apply(answer([id])).ok);
  await w.s.login();
  assert.equal((await w.s.call('POST', `/api/plan-items/${id}/open`)).status, 200);
  assert.ok(w.apply(answer([id])).ok);
  assert.equal(w.state(id), 'open');

  w.c.now = Date.now() + 60_000;
  w.work(id);
  assert.ok(w.apply(answer([id])).ok);
  assert.equal(w.state(id), 'done');
});

test('any other id is passed over, and the rest of the answer still applies', (t) => {
  const w = world(t);
  const [good, none, unfinished, dropped, kept, abandoned, building] = w.add([part('Good'), part('No task'), part('Unfinished'), part('Dropped'),
    promise('Nothing is lost'), part('Only a dropped task'), part('Gets a task now')]);
  const [foreign] = w.add([part('Of another project')], 'p2');
  for (const id of [good, unfinished, dropped, kept, foreign, building]) w.work(id);
  w.work(unfinished, 'held');
  w.work(abandoned, 'dropped');
  w.s.db.prepare("UPDATE plan_items SET state='dropped' WHERE id=?").run(dropped);

  const r = w.apply(answer(['no-such-item', none, unfinished, dropped, kept, foreign, abandoned, building, good], [entry('Show more', building)]));
  assert.ok(r.ok && r.ids.length === 1, 'the task is made');
  assert.deepEqual([good, none, unfinished, dropped, kept, foreign, abandoned, building].map(w.state),
    ['done', 'open', 'open', 'dropped', 'open', 'open', 'open', 'open']);
  assert.equal(w.events().length, 1);
  assert.deepEqual(all(w.s.db, "SELECT row_id FROM changes WHERE table_name='plan_item_state'").map((l) => l.row_id), [good]);
  assert.deepEqual(all(w.s.db, "SELECT 1 FROM events WHERE text_code='pm_goals_refused'"), []);
});

test('an answer without the list is accepted, and a list of the wrong form refuses the answer', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  w.work(id);
  assert.deepEqual(w.apply({ new_tasks: [] }), { ok: true, ids: [], left_out: 0 });
  assert.equal(w.state(id), 'open');

  for (const bad of [id, [5], null]) {
    const r = w.apply({ new_tasks: [], parts_finished: bad });
    assert.ok(!r.ok);
    assert.match(r.tech, /parts_finished is not a list of texts/);
    assert.ok(r.plain);
  }
  // A job that did not ask for the list takes none.
  assert.ok(!applyGoals(w.ctx, 'p1', answer([id]), { schema: GOALS_SCHEMA }).ok);
  assert.equal(w.state(id), 'open');
});

test('once every part of part 1 is done, the next job names the parts of part 2', (t) => {
  const w = world(t);
  const [first, second] = w.add([part('See a recipe'), part('Share a recipe', 2)]);
  /** Longer than the wait between two runs of the product manager. */
  const HOUR = 60 * 60_000;
  w.c.tick(5000);
  w.finish(w.claim(), answer([], [entry('Show a recipe', first)]));
  w.c.tick(5000);
  // Sorted and merged, as the engine would leave it.
  w.s.db.prepare("UPDATE tasks SET stage='merged', checks=?, merged_at=? WHERE title='Show a recipe'").run(JSON.stringify([{ cmd: 'test -f built.txt', expect: 'exit0' }]), w.c.now);
  w.c.tick(HOUR);
  const job = w.claim();
  assert.deepEqual(dataOf((job.payload as unknown as GoalsPayload).prompt).plan.parts_to_build_now,
    [{ id: first, text: 'See a recipe', asked_by: 'ai', tasks_merged: 1, tasks_not_finished: 0 }]);
  w.finish(job, answer([first]));
  assert.equal(w.state(first), 'done');

  w.c.tick(HOUR);
  const next = w.claim().payload as unknown as GoalsPayload;
  assert.deepEqual(dataOf(next.prompt).plan.parts_to_build_now, [{ id: second, text: 'Share a recipe', asked_by: 'ai' }]);
});

test('a short key inside the id of a finished part leaves the id whole', () => {
  const given = { outcome: 'ok', answer: answer(['item-test-1']) } as JobResult;
  const hidden = (key: string) => (hideResult('role', given, [key], GOALS_PARTS_SCHEMA) as { answer: { parts_finished: string[] } }).answer.parts_finished;
  assert.deepEqual(hidden('test'), ['item-test-1']);
  // A long key is a real secret, and is hidden there too.
  assert.deepEqual(hidden('item-test'), ['***-1']);
});
