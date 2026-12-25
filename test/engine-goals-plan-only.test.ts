// A project with parts of its plan still to build and no open goal, as one that came from a confirmed idea, has its next tasks
// planned from those parts: each task serves a part and no goal, and what the owner reads says 'plan' and not 'goals'. Driven
// directly with a fixed clock, like the goals job tests. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { GOALS_JOBS, goalsDue } from '../server/engine/goals-job.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import { GOALS_PARTS_SCHEMA, applyGoals, buildGoalsPrompt } from '../server/engine/roles/goals.ts';
import { teamLoad } from '../server/routes/team-load.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import type { ClaimedJob, FinishRequest, GoalsPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { T0, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };

const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });
const promise = (text: string): NewPlanItem => ({ kind: 'promise', text, askedBy: 'ai' });
const notIncluded = (text: string): NewPlanItem => ({ kind: 'not_included', text, askedBy: 'ai' });
const entry = (title: string, of = '', goal = '') => ({ title, description: `Build it: ${title}.`, goal, part: of });
const ok = (answer: unknown): FinishRequest => ({ result: { outcome: 'ok', answer } });

/** A running loop with a working product manager, no goal and an empty queue (N-1 is merged). p2 is another project. */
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
  c.tick(5000);
  const add = (items: NewPlanItem[], project = 'p1') => addPlanItems(ctx, project, items, { actor: 'owner', via: 'app' }).ids;
  const addGoal = () => s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(c.now);
  const setState = (id: string, state: string) => s.db.prepare('UPDATE plan_items SET state=? WHERE id=?').run(state, id);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: ClaimedJob, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  const goalsJobs = () => all<{ id: string }>(s.db, `SELECT id FROM jobs WHERE ${GOALS_JOBS}`);
  /** The tasks the product manager planned, with their goal and the part they build. */
  const planned = () => all<{ title: string; goal_id: string | null; item: string | null }>(s.db,
    "SELECT t.title, t.goal_id, l.plan_item_id AS item FROM tasks t LEFT JOIN task_plan_items l ON l.task_id=t.id WHERE t.source='pm' ORDER BY t.seq")
    .map((r) => ({ ...r }));
  const event = (code: string) => one<{ text_tech: string; text_plain: string }>(s.db, 'SELECT text_tech, text_plain FROM events WHERE text_code=?', code);
  const atWork = () => teamLoad(s.db, 'p1', c.now).find((l) => / job leased$/.test(l.tech));
  return { s, c, ctx, add, addGoal, setState, claim, finish, goalsJobs, planned, event, atWork };
}

const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };
const payloadOf = (job: ClaimedJob) => job.payload as unknown as GoalsPayload;
/** No 'goals' and at least one 'plan' in either wording. */
function saysPlan(said: { text_tech: string; text_plain: string } | undefined) {
  assert.ok(said, 'something was said');
  for (const s of [said.text_tech, said.text_plain]) { assert.match(s, /\bplan\b/); assert.doesNotMatch(s, /\bgoals?\b/); }
}

test('no goal and one open part: a planning job is made and its prompt names the part', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe'), promise('Works with no network')]);
  assert.equal(goalsDue(w.s.db, 'p1', w.c.now), true);
  const job = must(w.claim());
  const p = payloadOf(job);
  assert.equal(p.role_name, 'goals');
  assert.deepEqual(p.goals, []);
  assert.deepEqual(p.parts, [{ id, text: 'See a recipe' }]);
  assert.deepEqual(p.schema, GOALS_PARTS_SCHEMA);
  assert.match(p.prompt, /See a recipe/);
  assert.match(p.prompt, /"goals": \[\]/);
  assert.match(p.prompt, /There are no goals: plan the next tasks for the parts still to build, and leave `goal` an empty text\./);
});

test('no goal and only a promise, only something not included, or only a finished part: no job', (t) => {
  for (const [name, items, state] of [
    ['a promise', [promise('Works with no network')], 'open'],
    ['not included', [notIncluded('No accounts')], 'open'],
    ['a finished part', [part('See a recipe')], 'done'],
    ['a dropped part', [part('See a recipe')], 'dropped'],
  ] as const) {
    const w = world(t);
    const [id] = w.add([...items]);
    w.setState(id, state);
    assert.equal(buildGoalsPrompt(w.s.db, 'p1'), null, name);
    assert.equal(w.claim(), null, name);
    assert.equal(w.goalsJobs().length, 0, name);
  }
});

test('an answer with an empty goal and an open part makes a task with no goal, linked to that part', (t) => {
  const w = world(t);
  const [now, later] = w.add([part('See a recipe'), part('Share a recipe', 2)]);
  const job = must(w.claim());
  w.finish(job, ok({ new_tasks: [entry('Show the list', now), entry('Send a link', later)] }));
  assert.deepEqual(w.planned(), [{ title: 'Show the list', goal_id: null, item: now }, { title: 'Send a link', goal_id: null, item: later }]);
  assert.equal(one<{ stage: string }>(w.s.db, "SELECT stage FROM tasks WHERE title='Show the list'")!.stage, 'triage');
});

test('an empty goal with no part, a finished part or another project\'s part makes no task', (t) => {
  const w = world(t);
  const [, done] = w.add([part('See a recipe'), part('Add a recipe'), promise('Works with no network')]);
  const [foreign] = w.add([part('Another app')], 'p2');
  const [kept] = w.add([promise('Keeps what you wrote')]);
  w.setState(done, 'done');
  const r = applyGoals(w.ctx, 'p1', { new_tasks: [entry('No part'), entry('Finished part', done), entry('Their part', foreign), entry('A promise', kept), entry('No such part', 'nothing')] },
    { schema: GOALS_PARTS_SCHEMA });
  assert.deepEqual(r, { ok: true, ids: [], left_out: 5 });
  assert.deepEqual(w.planned(), []);
});

test('with an open goal an entry with an empty goal is still left out, and the prompt has no rule for no goals', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  w.addGoal();
  assert.doesNotMatch(buildGoalsPrompt(w.s.db, 'p1')!, /There are no goals/);
  const job = must(w.claim());
  w.finish(job, ok({ new_tasks: [entry('No goal', id), entry('For the goal', id, 'g1')] }));
  assert.deepEqual(w.planned(), [{ title: 'For the goal', goal_id: 'g1', item: id }]);
});

test('a goal added while the product manager worked: the entry without one is left out and it is asked again', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  const job = must(w.claim());
  w.addGoal();
  w.finish(job, ok({ new_tasks: [entry('Show the list', id)] }));
  assert.deepEqual(w.planned(), []);
  w.c.tick(11 * 60_000);
  assert.equal(goalsDue(w.s.db, 'p1', w.c.now), true);
});

test('with no goal the line about who is at work and the recorded events say plan', (t) => {
  const made = world(t);
  const [id] = made.add([part('See a recipe')]);
  const job = must(made.claim());
  assert.deepEqual(made.atWork(), { tech: 'Product manager: plan job leased', plain: 'Product manager is planning tasks from your plan.' });
  made.finish(job, ok({ new_tasks: [entry('Show the list', id)] }));
  saysPlan(made.event('pm_goals_made'));
  assert.equal(made.event('pm_goals_made')!.text_plain, 'The product manager planned 1 new task from your plan.');

  for (const [code, body] of [
    ['pm_goals_none', ok({ new_tasks: [] })],
    ['pm_goals_refused', ok({ nothing: true })],
    ['pm_goals_refused', { result: { outcome: 'error', detail: 'the answer was cut off' } }],
  ] as const) {
    const w = world(t);
    w.add([part('See a recipe')]);
    w.finish(must(w.claim()), body);
    saysPlan(w.event(code));
  }
});

test('with no goal the events that planning rests or waits say plan', (t) => {
  const failing = world(t);
  failing.add([part('See a recipe')]);
  for (let i = 0; i < 3; i += 1) {
    failing.finish(must(failing.claim()), { result: { outcome: 'env_failed', detail: 'no disk space' } });
    failing.c.tick(11 * 60_000);
  }
  saysPlan(failing.event('pm_goals_failed'));

  const unsorted = words('pm_goals_unsorted', { n: 3, from: 'plan' });
  saysPlan({ text_tech: unsorted.tech, text_plain: unsorted.plain });
});

test('with a goal the line about who is at work and the recorded event say goals', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  w.addGoal();
  const job = must(w.claim());
  assert.deepEqual(w.atWork(), { tech: 'Product manager: goals job leased', plain: 'Product manager is planning tasks from your goals.' });
  w.finish(job, ok({ new_tasks: [entry('Show the list', id, 'g1')] }));
  assert.equal(w.event('pm_goals_made')!.text_plain, 'The product manager planned 1 new task from your goals.');
  assert.equal(w.event('pm_goals_made')!.text_tech, 'goals answer: 1 task(s) made, 0 left out');
});
