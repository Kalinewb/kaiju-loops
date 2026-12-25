// A part to build now is planned from all the tasks linked to it, also those older than the newest the prompt names, and a
// dropped one does not count as built. Driven directly with a fixed clock. Every value here is made up. No model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { buildGoalsPrompt } from '../server/engine/roles/goals.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const CHECKS = JSON.stringify([{ cmd: 'node --test test/a.test.ts', expect: 'exit0' }]);
const RULE = '- A task with a `part` already builds that part. Before you plan more for a part, read its tasks, and plan only what they leave out.';
const DROPPED = '- A task whose stage is `dropped` was never built, so it does not count as part of what is there. Do not propose the same task again. If the part is not whole without it, plan that piece in another way.';

const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });
const promise = (text: string): NewPlanItem => ({ kind: 'promise', text, askedBy: 'ai' });

/** One project with one open goal; its only task, N-1, is merged. Tasks made here are numbered from 2 up. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'A place for recipes',?)").run(c.now);
  const add = (items: NewPlanItem[]) => addPlanItems(ctx, 'p1', items, { actor: 'owner', via: 'app' }).ids;
  const setState = (id: string, state: string) => s.db.prepare('UPDATE plan_items SET state=? WHERE id=?').run(state, id);
  let seq = 1;
  const task = (title: string, stage: string, item?: string) => {
    seq += 1;
    s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage, checks, stage_since, created_at, updated_at) VALUES (?,'p1',?,?,?,?,?,?,?)")
      .run(`N-${seq}`, seq, title, stage, CHECKS, c.now, c.now, c.now);
    if (item) s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(`N-${seq}`, item);
  };
  const many = (n: number, name: string, stage: string, item?: string) => {
    for (let i = 1; i <= n; i++) task(`${name} ${i}`, stage, item);
  };
  const prompt = () => {
    const text = buildGoalsPrompt(s.db, 'p1');
    assert.ok(text);
    return text;
  };
  const data = () => {
    const text = prompt();
    return JSON.parse(text.slice(text.indexOf('\n{\n') + 1)) as Data;
  };
  return { s, add, setState, task, many, prompt, data };
}

type Named = { title: string; stage: string; part?: string };
interface Data {
  unfinished_tasks: Named[]; finished_tasks: Named[];
  unfinished_tasks_not_shown?: number; finished_tasks_of_parts_not_shown?: number;
}

const titles = (list: Named[]) => list.map((e) => e.title);
const numbered = (name: string, from: number, to: number) =>
  Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => `${name} ${from + (to < from ? -i : i)}`);

test('a merged and a dropped task of a part to build now are named when older than the 40 newest finished', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.task('Store a recipe', 'merged', now);
  w.task('Print a recipe', 'dropped', now);
  w.many(45, 'Newer', 'merged');
  w.task('Newest of the part', 'merged', now);
  const { finished_tasks: list, ...rest } = w.data();
  assert.deepEqual(titles(list), ['Newest of the part', ...numbered('Newer', 45, 7), 'Print a recipe', 'Store a recipe']);
  assert.deepEqual(list.at(-2), { title: 'Print a recipe', stage: 'dropped', part: now });
  assert.deepEqual(list.at(-1), { title: 'Store a recipe', stage: 'merged', part: now });
  assert.ok(!('finished_tasks_of_parts_not_shown' in rest));
});

test('an unfinished task of a part to build now is named past the 60, and the count is of those really not named', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.task('Draw the list', 'ready', now);
  w.task('Held of the part', 'held', now);
  w.many(70, 'Newer', 'ready');
  w.task('Newest of the part', 'ready', now);
  const data = w.data();
  assert.deepEqual(titles(data.unfinished_tasks), ['Draw the list', 'Held of the part', ...numbered('Newer', 12, 70), 'Newest of the part']);
  assert.deepEqual(data.unfinished_tasks[0], { title: 'Draw the list', stage: 'ready', part: now });
  assert.equal(data.unfinished_tasks_not_shown, 73 - data.unfinished_tasks.length);
});

test('an old task without a link, or of a later, a done or a dropped part, is still left out', (t) => {
  const w = world(t);
  const [, later, done, dropped] = w.add([part('See a recipe'), part('Share a recipe', 2), part('Sign in'), part('Rate a recipe')]);
  w.setState(done, 'done');
  w.setState(dropped, 'dropped');
  for (const stage of ['ready', 'merged']) {
    w.task(`Old, no link, ${stage}`, stage);
    w.task(`Old, later, ${stage}`, stage, later);
    w.task(`Old, done, ${stage}`, stage, done);
    w.task(`Old, dropped, ${stage}`, stage, dropped);
  }
  w.many(60, 'Waiting', 'ready');
  w.many(40, 'Finished', 'merged');
  const data = w.data();
  assert.deepEqual(titles(data.unfinished_tasks), numbered('Waiting', 1, 60));
  assert.deepEqual(titles(data.finished_tasks), numbered('Finished', 40, 1));
  assert.equal(data.unfinished_tasks_not_shown, 4);
  assert.ok(!('finished_tasks_of_parts_not_shown' in data));
});

test('at most 100 finished tasks of the parts are added, merged before dropped and the newest first', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.many(70, 'Merged', 'merged', now);
  w.many(50, 'Dropped', 'dropped', now);
  w.many(40, 'Newer', 'merged');
  const data = w.data();
  // All 70 merged ones and the 30 newest dropped ones.
  assert.deepEqual(titles(data.finished_tasks), [...numbered('Newer', 40, 1), ...numbered('Dropped', 50, 21), ...numbered('Merged', 70, 1)]);
  assert.equal(data.finished_tasks_of_parts_not_shown, 20);
});

test('with exactly 100 extra finished tasks nothing is said to be left out', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.many(100, 'Merged', 'merged', now);
  w.many(40, 'Newer', 'merged');
  const data = w.data();
  assert.equal(data.finished_tasks.length, 140);
  assert.ok(!('finished_tasks_of_parts_not_shown' in data));
});

test('at most 100 unfinished tasks of the parts are added, the newest first', (t) => {
  const w = world(t);
  const [now] = w.add([part('See a recipe')]);
  w.many(105, 'Of the part', 'ready', now);
  w.many(60, 'Newer', 'ready');
  const data = w.data();
  assert.deepEqual(titles(data.unfinished_tasks), [...numbered('Of the part', 6, 105), ...numbered('Newer', 1, 60)]);
  assert.equal(data.unfinished_tasks_not_shown, 5);
});

test('the rule about dropped tasks follows the one about parts, and only with parts to build now', (t) => {
  const w = world(t);
  w.add([promise('Nothing is lost')]);
  assert.ok(!w.prompt().includes(DROPPED));
  w.add([part('See a recipe')]);
  assert.ok(w.prompt().includes(`${RULE}\n${DROPPED}\n`));
});

test('with no open part the prompt is the same with and without links', (t) => {
  const w = world(t);
  const [done] = w.add([part('See a recipe'), promise('Nothing is lost')]);
  w.setState(done, 'done');
  w.task('Draw the list', 'ready', done);
  w.task('Store a recipe', 'merged', done);
  w.many(60, 'Waiting', 'ready', done);
  w.many(40, 'Finished', 'merged', done);
  const linked = w.prompt();
  w.s.db.prepare('DELETE FROM task_plan_items').run();
  assert.equal(linked, w.prompt());
});
