// The product manager is told which part of the plan each task already builds, so that it does not plan the same piece again
// under another title. A task names its part only when the prompt names that part among those to build now. Driven directly
// with a fixed clock. Every value here is made up. No model and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setPhase } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import { buildGoalsPrompt } from '../server/engine/roles/goals.ts';
import { splitWaiting } from '../server/engine/split.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import type { RolePayload } from '../shared/runner-api.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const CHECKS = JSON.stringify([{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }]);
const RULE = '- A task with a `part` already builds that part. Before you plan more for a part, read its tasks, and plan only what they leave out.';
const PLAN_FIRST = '- `plan` is what the app is to be. Plan tasks for what stands in `parts_to_build_now` before anything else.';

const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });
const promise = (text: string): NewPlanItem => ({ kind: 'promise', text, askedBy: 'ai' });

/** One project with a working product manager and one open goal; its only task, N-1, is merged. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(c.now);
  c.tick(5000);
  const add = (items: NewPlanItem[]) => addPlanItems(ctx, 'p1', items, { actor: 'owner', via: 'app' }).ids;
  const setState = (id: string, state: string) => s.db.prepare('UPDATE plan_items SET state=? WHERE id=?').run(state, id);
  const link = (taskId: string, item: string) => s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(taskId, item);
  let seq = 1;
  const task = (title: string, stage: string, item?: string) => {
    seq += 1;
    s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, created_at, updated_at) VALUES (?,'p1',?,?,?,?,?,?,?)")
      .run(`N-${seq}`, seq, title, stage, CHECKS, c.now, c.now, c.now);
    if (item) link(`N-${seq}`, item);
  };
  const prompt = () => {
    const text = buildGoalsPrompt(s.db, 'p1');
    assert.ok(text);
    return text;
  };
  return { s, c, ctx, m, add, setState, link, task, prompt };
}

type Named = { title: string; stage: string; part?: string };
const dataOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('\n{\n') + 1)) as
  { plan?: { parts_to_build_now: { id: string; text: string }[] }; unfinished_tasks: Named[]; finished_tasks: Named[] };
/** Every task the prompt names, by title. */
const tasksOf = (prompt: string) => Object.fromEntries([...dataOf(prompt).unfinished_tasks, ...dataOf(prompt).finished_tasks].map((e) => [e.title, e]));

test('an unfinished, a merged and a dropped task of a part to build now each carry its id', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.task('Draw the list', 'ready', now);
  w.task('Store a recipe', 'merged', now);
  w.task('Print a recipe', 'dropped', now);
  const prompt = w.prompt();
  const id = dataOf(prompt).plan!.parts_to_build_now[0].id;
  assert.equal(id, now);
  const tasks = tasksOf(prompt);
  assert.deepEqual(tasks['Draw the list'], { title: 'Draw the list', stage: 'ready', part: id });
  assert.deepEqual(tasks['Store a recipe'], { title: 'Store a recipe', stage: 'merged', part: id });
  assert.deepEqual(tasks['Print a recipe'], { title: 'Print a recipe', stage: 'dropped', part: id });
});

test('a task with no link, or of a part for later, a done part or a dropped part, names no part', (t) => {
  const w = world(t);
  const [, later, done, dropped] = w.add([part('See a recipe'), part('Share a recipe', 2), part('Sign in'), part('Rate a recipe')]);
  w.setState(done, 'done');
  w.setState(dropped, 'dropped');
  w.task('No link', 'ready');
  w.task('Later', 'ready', later);
  w.task('Done', 'merged', done);
  w.task('Dropped', 'dropped', dropped);
  const prompt = w.prompt();
  const tasks = tasksOf(prompt);
  for (const title of ['No link', 'Later', 'Done', 'Dropped']) assert.deepEqual(Object.keys(tasks[title]), ['title', 'stage'], title);
  for (const id of [later, done, dropped]) assert.ok(!prompt.includes(id));
});

test('a part that is past the 40 shown is not named on a task', (t) => {
  const w = world(t);
  const ids = w.add(Array.from({ length: 41 }, (_, i) => part(`Part ${i + 1}`)));
  w.task('Of the last shown', 'ready', ids[39]);
  w.task('Of the one cut', 'ready', ids[40]);
  w.task('Merged of the one cut', 'merged', ids[40]);
  const prompt = w.prompt();
  const tasks = tasksOf(prompt);
  assert.equal(tasks['Of the last shown'].part, ids[39]);
  assert.ok(!('part' in tasks['Of the one cut']));
  assert.ok(!('part' in tasks['Merged of the one cut']));
  assert.ok(!prompt.includes(ids[40]));
});

test('the rule follows the one that says to plan for the parts first, and only with parts to build now', (t) => {
  const w = world(t);
  w.add([promise('Nothing is lost')]);
  assert.ok(w.prompt().includes(PLAN_FIRST));
  assert.ok(!w.prompt().includes(RULE));

  w.add([part('See a recipe')]);
  assert.ok(w.prompt().includes(`${PLAN_FIRST}\n${RULE}\n`));
});

test('without open parts the prompt has neither the key nor the rule, also with tasks of finished parts', (t) => {
  const w = world(t);
  const [done, dropped] = w.add([part('See a recipe'), part('Share a recipe'), promise('Nothing is lost')]);
  w.setState(done, 'done');
  w.setState(dropped, 'dropped');
  w.task('Draw the list', 'ready', done);
  w.task('Store a recipe', 'merged', done);
  w.task('Send a recipe', 'dropped', dropped);
  const prompt = w.prompt();
  assert.ok(!prompt.includes('"part"'));
  assert.ok(!prompt.includes(RULE));
  w.s.db.prepare('DELETE FROM task_plan_items').run();
  assert.equal(prompt, w.prompt());
});

test('the tasks of a split name the part of the task that was split', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.link('N-1', now);
  w.s.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id='N-1'").run();
  setPhase(w.s.db, { id: 'N-1', project_id: 'p1' }, splitWaiting(3), w.c.now);
  const job = claimWork(w.ctx, w.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(job);
  assert.equal((job.payload as RolePayload).role_name, 'split');
  const child = (title: string, files: string) => ({ title, body: `${title}.`, checks: [{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }], files: [files] });
  finishWork(w.ctx, w.m.machine_id, job.id, { result: { outcome: 'ok', answer: {
    can_split: true, reason: 'Two areas.', children: [child('Read the recipe', 'server/a/*'), child('Draw the recipe', 'web/*')],
  } } });
  const tasks = tasksOf(w.prompt());
  assert.equal(tasks['Read the recipe'].part, now);
  assert.equal(tasks['Draw the recipe'].part, now);
});

test('a project with parts and no goal has its tasks name their part', (t) => {
  const w = world(t);
  w.s.db.prepare('DELETE FROM goals').run();
  const [now] = w.add([part('See a recipe')]);
  w.task('Draw the list', 'ready', now);
  const prompt = w.prompt();
  assert.equal(tasksOf(prompt)['Draw the list'].part, now);
  assert.ok(prompt.includes(RULE));
});
