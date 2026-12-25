// A task the product manager plans for a part of the plan remembers which part (table task_plan_items). The job asks for the
// part only when the plan has open parts, and the tasks of a split build what the whole task was to build. Driven directly
// with a fixed clock, as the goals and split tests are. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hideResult } from '../runner/hide-report.ts';
import { undo } from '../server/changes.ts';
import { setPhase } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import { GOALS_PARTS_SCHEMA, GOALS_SCHEMA, applyGoals } from '../server/engine/roles/goals.ts';
import { applyTriage } from '../server/engine/roles/pm.ts';
import { splitWaiting } from '../server/engine/split.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import type { ClaimedJob, GoalsPayload, JobResult, RolePayload } from '../shared/runner-api.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };

const entry = (title: string, part?: string) => ({ title, description: `Build it: ${title}.`, goal: 'g1', ...(part === undefined ? {} : { part }) });
const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });
const promise = (text: string): NewPlanItem => ({ kind: 'promise', text, askedBy: 'ai' });

/** A running loop with a working product manager, one open goal and an empty queue (N-1 is merged). p2 is another project. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','OT','Other',?)").run(T0);
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(c.now);
  c.tick(5000);
  const add = (items: NewPlanItem[], project = 'p1') => addPlanItems(ctx, project, items, { actor: 'owner', via: 'app' }).ids;
  const claim = (): ClaimedJob => {
    const job = claimWork(ctx, m.machine_id, SLOTS);
    assert.ok(job, 'a job was handed out');
    return job;
  };
  const finish = (job: ClaimedJob, answer: unknown) => finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'ok', answer } });
  /** Every link, by the task's title. */
  const links = () => Object.fromEntries(all<{ title: string; item: string | null }>(s.db,
    "SELECT t.title, l.plan_item_id AS item FROM tasks t LEFT JOIN task_plan_items l ON l.task_id=t.id WHERE t.source='pm' ORDER BY t.seq")
    .map((r) => [r.title, r.item]));
  const refusals = () => all<{ text_tech: string }>(s.db, "SELECT text_tech FROM events WHERE text_code='pm_goals_refused'");
  return { s, c, ctx, m, add, claim, finish, links, refusals };
}

const schemaOf = (job: ClaimedJob) => (job.payload as unknown as GoalsPayload).schema;

test('with open parts the job asks each task for its part, and a named part is linked', (t) => {
  const w = world(t);
  const [now, later] = w.add([part('See a recipe'), part('Share a recipe', 2)]);
  const job = w.claim();
  assert.deepEqual(schemaOf(job), GOALS_PARTS_SCHEMA);
  const list = (GOALS_PARTS_SCHEMA.properties as any).new_tasks.items;
  assert.deepEqual(list.required, ['title', 'description', 'goal', 'part']);
  assert.equal(list.additionalProperties, false);
  assert.ok((job.payload as unknown as GoalsPayload).prompt.includes(now), 'the prompt gives the id to copy');

  w.finish(job, { new_tasks: [entry('Show a recipe', now), entry('Send a recipe', ` ${later} `)] });
  assert.deepEqual(w.links(), { 'Show a recipe': now, 'Send a recipe': later });
  assert.deepEqual(w.refusals(), []);
});

test('an id that is not an open part of this project gives a task without a link and refuses nothing', (t) => {
  const w = world(t);
  const [, dropped, done, kept] = w.add([part('See a recipe'), part('Dropped part'), part('Done part'), promise('Nothing is lost')]);
  const [foreign] = w.add([part('Of another project')], 'p2');
  w.s.db.prepare("UPDATE plan_items SET state='dropped' WHERE id=?").run(dropped);
  w.s.db.prepare("UPDATE plan_items SET state='done' WHERE id=?").run(done);
  const job = w.claim();
  w.finish(job, { new_tasks: [entry('Unknown', 'no-such-item'), entry('Another project', foreign), entry('Dropped', dropped), entry('Done', done), entry('Empty', '')] });
  assert.deepEqual(w.links(), { Unknown: null, 'Another project': null, Dropped: null, Done: null, Empty: null });
  assert.deepEqual(w.refusals(), []);

  // A promise is not a part.
  assert.deepEqual(applyGoals(w.ctx, 'p1', { new_tasks: [entry('Promise', kept)] }, { schema: GOALS_PARTS_SCHEMA }), { ok: true, ids: ['N-7'], left_out: 0 });
  assert.equal(w.links().Promise, null);
});

test('an answer without part is accepted, and a part that is not text is refused', (t) => {
  const w = world(t);
  w.add([part('See a recipe')]);
  w.finish(w.claim(), { new_tasks: [entry('Stored answer')] });
  assert.deepEqual(w.links(), { 'Stored answer': null });
  assert.deepEqual(w.refusals(), []);

  const r = applyGoals(w.ctx, 'p1', { new_tasks: [{ ...entry('A number'), part: 5 }] }, { schema: GOALS_PARTS_SCHEMA });
  assert.ok(!r.ok);
  assert.match(r.tech, /part that is not text/);
  assert.ok(r.plain);
  assert.deepEqual(Object.keys(w.links()), ['Stored answer']);
});

test('without open parts the job uses GOALS_SCHEMA and an answer with part is refused', (t) => {
  const w = world(t);
  const [finished] = w.add([part('Finished part'), promise('Nothing is lost')]);
  w.s.db.prepare("UPDATE plan_items SET state='done' WHERE id=?").run(finished);
  const job = w.claim();
  assert.deepEqual(schemaOf(job), GOALS_SCHEMA);
  w.finish(job, { new_tasks: [entry('Show a recipe', '')] });
  assert.deepEqual(w.links(), {});
  assert.match(w.refusals()[0].text_tech, /only title, description and goal/);
  // Without a job's schema the same holds.
  assert.ok(!applyGoals(w.ctx, 'p1', { new_tasks: [entry('Show a recipe', '')] }).ok);
});

test('a part that is done while the product manager works gives a task without a link', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  const job = w.claim();
  w.s.db.prepare("UPDATE plan_items SET state='done' WHERE id=?").run(now);
  w.finish(job, { new_tasks: [entry('Show a recipe', now)] });
  assert.deepEqual(w.links(), { 'Show a recipe': null });
  assert.deepEqual(w.refusals(), []);
});

const SPLIT_ANSWER = {
  can_split: true, reason: 'Two areas.',
  children: [
    { title: 'Read the recipe', body: 'Read it.', checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: ['server/a/*'] },
    { title: 'Draw the recipe', body: 'Draw it.', checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: ['web/*'] },
  ],
};

/** N-1 has used its tries and waits for the product manager's split; the split is claimed and answered. */
function splitFirstTask(w: ReturnType<typeof world>) {
  w.s.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id='N-1'").run();
  setPhase(w.s.db, { id: 'N-1', project_id: 'p1' }, splitWaiting(3), w.c.now);
  const job = w.claim();
  assert.equal((job.payload as RolePayload).role_name, 'split');
  w.finish(job, SPLIT_ANSWER);
  return all<{ id: string; item: string | null }>(w.s.db,
    "SELECT t.id, l.plan_item_id AS item FROM tasks t LEFT JOIN task_plan_items l ON l.task_id=t.id WHERE t.parent_id='N-1' ORDER BY t.seq").map((r) => r.item);
}

test('the tasks a split makes build the same part as the task that was split', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.s.db.prepare("INSERT INTO task_plan_items (task_id, plan_item_id) VALUES ('N-1', ?)").run(now);
  assert.deepEqual(splitFirstTask(w), [now, now]);
});

test('the tasks a split makes have no link when the task that was split has none', (t) => {
  const w = world(t);
  w.add([part('See a recipe')]);
  assert.deepEqual(splitFirstTask(w), [null, null]);
});

test('Undo of a change to a linked task still works, and the link stays', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.finish(w.claim(), { new_tasks: [entry('Show a recipe', now)] });
  const task = () => ({ ...one(w.s.db, "SELECT * FROM tasks WHERE title='Show a recipe'") });
  const before = task();
  const sorted = applyTriage(w.ctx, String(before.id), {
    decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.',
    checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: ['web/src/recipe.tsx'],
  });
  assert.ok(sorted.ok);
  undo(w.s.db, sorted.changeId);
  assert.deepEqual(task(), before);
  assert.deepEqual(w.links(), { 'Show a recipe': now });
});

test('a short key inside the id of a part leaves the id whole', () => {
  const hidden = (key: string) => (hideResult('role', { outcome: 'ok', answer: { new_tasks: [{ ...entry('Run the test', 'item-test-1'), goal: 'goal-test' }] } } as JobResult,
    [key], GOALS_PARTS_SCHEMA) as { answer: { new_tasks: Record<string, string>[] } }).answer.new_tasks[0];
  assert.deepEqual([hidden('test').part, hidden('test').goal, hidden('test').title], ['item-test-1', 'goal-test', 'Run the ***']);
  // A long key is a real secret, and is hidden there too.
  assert.equal(hidden('item-test').part, '***-1');
});
