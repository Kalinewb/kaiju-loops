// A done part of the plan opens again when the search for a breaking change takes one of its tasks back out of the main
// line. The search is finished as in engine-bisect-finish.test.ts and the plan is made as in engine-plan-part-done.test.ts,
// with a clock that starts at the real time, because the undo log is stamped with it. Every value here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { undo } from '../server/changes.ts';
import { createJob, leaseJob } from '../server/engine/jobs.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { finishWork } from '../server/engine/report.ts';
import { GOALS_PARTS_SCHEMA, applyGoals, buildGoalsPrompt } from '../server/engine/roles/goals.ts';
import { PLAN_ITEMS_OPEN_MAX } from '../shared/plan.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import { BISECT_CODES, words } from '../shared/words.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const RED_SHA = 'a'.repeat(40);
const REVERT_SHA = 'b'.repeat(40);

const part = (text: string, slice = 1): NewPlanItem => ({ kind: 'part', text, slice, askedBy: 'ai' });

type Outcome = { code: string; tech: string };
const done = (outcomes: Outcome[], o: Record<string, unknown> = {}) =>
  ({ result: { outcome: 'done' as const, culprit: 'N-2', revert_sha: REVERT_SHA as string | null, suspects: ['N-2'], outcomes, ...o } });
const REVERTED = done([{ code: 'reverted', tech: 'reverted N-2 as bbbb' }]);

/** A Maintained project whose main line is red on RED_SHA, with the merged task N-2. p2 is another project. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(Date.now()); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { projectStage: 'maintained' });
  s.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','OT','Other',?)").run(T0);
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  s.db.prepare("UPDATE tasks SET merged_at=?, merged_sha='sha0' WHERE id='N-2'").run(c.now);
  c.tick(10);
  const started = c.now;
  s.db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b-red','p1',?,'g0',?,?,'red','[]')")
    .run(RED_SHA, started, started);

  const add = (items: NewPlanItem[], project = 'p1') => addPlanItems(ctx, project, items, { actor: 'owner', via: 'app' }).ids;
  const link = (item: string, task = 'N-2') => s.db.prepare('INSERT INTO task_plan_items (task_id, plan_item_id) VALUES (?,?)').run(task, item);
  const apply = (finished: string[]) => applyGoals(ctx, 'p1', { new_tasks: [], parts_finished: finished }, { schema: GOALS_PARTS_SCHEMA });
  const setState = (id: string, state: string) => s.db.prepare('UPDATE plan_items SET state=? WHERE id=?').run(state, id);
  const state = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM plan_items WHERE id=?', id).state;
  const job = (more: Record<string, unknown> = {}) => {
    const id = createJob(s.db, { kind: 'bisect', projectId: 'p1', machineId: m.machine_id, payload: {
      kind: 'bisect', project: { id: 'p1', key: 'N', name: 'Notch', repo_url: null, main_branch: 'main' }, green: 'g0', red: RED_SHA,
      merged: [{ task_id: 'N-2', from: 'g0', sha: 'sha0' }], checks: [{ cmd: 'npm test', expect: 'exit0' }], timeout_s: 60, ...more,
    } }, c.now);
    leaseJob(s.db, id, c.now, ctx.leaseMs);
    return id;
  };
  const finish = (id: string, req: unknown) => finishWork(ctx, m.machine_id, id, req as Parameters<typeof finishWork>[3]);
  const events = () => all<{ project_id: string; task_id: string | null; actor_kind: string; kind: string; text_tech: string; text_plain: string; data: string }>(s.db,
    "SELECT project_id, task_id, actor_kind, kind, text_tech, text_plain, data FROM events WHERE text_code='plan_part_reopened' ORDER BY rowid");
  /** The lines of the undo log that opened this item. */
  const opened = (id: string) => all<{ id: string; actor: string; via: string; before: string; after: string }>(s.db,
    "SELECT id, actor, via, before, after FROM changes WHERE table_name='plan_item_state' AND row_id=? AND json_extract(after, '$.state')='open' ORDER BY rowid", id);
  const planTold = () => ctx.seen.some((msg) => msg.topic === 'plan' && msg.project === 'N');
  /** A part that N-2 builds, marked done the way the product manager does it. */
  const donePart = (text = 'See a recipe') => {
    const [id] = add([part(text)]);
    link(id);
    assert.ok(apply([id]).ok);
    assert.equal(state(id), 'done');
    return id;
  };
  return { s, c, ctx, add, link, apply, setState, state, job, finish, events, opened, planTold, donePart, started };
}

const dataOf = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf('\n{\n') + 1));

test('a done part whose task is taken back out is open again, with one undo line, one event and a message to the Plan screens', (t) => {
  const w = world(t);
  const id = w.donePart();
  w.ctx.seen.length = 0;
  w.finish(w.job(), REVERTED);

  assert.equal(w.state(id), 'open');
  const [line, ...others] = w.opened(id);
  assert.deepEqual(others, []);
  assert.deepEqual([line.actor, line.via, JSON.parse(line.before), JSON.parse(line.after)], ['system', 'engine', { state: 'done' }, { state: 'open' }]);

  const [event, ...more] = w.events();
  assert.deepEqual(more, []);
  assert.deepEqual([event.project_id, event.task_id, event.actor_kind, event.kind, JSON.parse(event.data)], ['p1', null, 'system', 'moved', { item: id }]);
  assert.equal(event.text_plain, 'A part of your plan is open again: "See a recipe". Work for it was taken back out, because the tests failed afterwards.');
  assert.ok(!event.text_plain.includes(id) && !event.text_plain.includes('N-2'));
  assert.ok(event.text_tech.includes(id) && event.text_tech.includes('N-2'));
  assert.equal(words('plan_part_reopened').plain, 'A part of your plan is open again. Work for it was taken back out, because the tests failed afterwards.');
  assert.ok(w.planTold());
});

test('the product manager is asked about the part again', (t) => {
  const w = world(t);
  const id = w.donePart();
  w.add([part('Share a recipe', 2)]);
  const names = () => dataOf(buildGoalsPrompt(w.s.db, 'p1')!).plan.parts_to_build_now.map((p: { text: string }) => p.text);
  assert.deepEqual(names(), ['Share a recipe']);
  w.finish(w.job(), REVERTED);
  assert.deepEqual(names(), ['See a recipe']);
  assert.equal(dataOf(buildGoalsPrompt(w.s.db, 'p1')!).plan.parts_to_build_now[0].id, id);
});

test('the part is not closed while the task is unfinished, and is closed after the task was merged again', (t) => {
  const w = world(t);
  const id = w.donePart();
  w.finish(w.job(), REVERTED);
  assert.ok(w.apply([id]).ok);
  assert.equal(w.state(id), 'open');

  w.c.now = Date.now() + 60_000;
  w.s.db.prepare("UPDATE tasks SET stage='merged', merged_at=?, merged_sha='sha9' WHERE id='N-2'").run(w.c.now);
  assert.ok(w.apply([id]).ok);
  assert.equal(w.state(id), 'done');
});

test('Undo of the line makes the part done again', (t) => {
  const w = world(t);
  const id = w.donePart();
  w.finish(w.job(), REVERTED);
  undo(w.s.db, w.opened(id)[0].id);
  assert.equal(w.state(id), 'done');
});

const LEFT_ALONE: [string, NewPlanItem, string, string?][] = [
  ['an open part', part('Open'), 'open'],
  ['a dropped part', part('Dropped'), 'dropped'],
  ['a promise', { kind: 'promise', text: 'Nothing is lost', askedBy: 'ai' }, 'done'],
  ['a part of another project', part('Of another project'), 'done', 'p2'],
];

test('a part that is open or dropped, a promise and another project\'s part are left alone', (t) => {
  for (const [name, item, state, project] of LEFT_ALONE) {
    const w = world(t);
    const [id] = w.add([item], project);
    w.link(id);
    w.setState(id, state);
    w.ctx.seen.length = 0;
    w.finish(w.job(), REVERTED);

    assert.equal(one<{ stage: string }>(w.s.db, "SELECT stage FROM tasks WHERE id='N-2'").stage, 'ready', `${name}: the task is taken back`);
    assert.equal(w.state(id), state, name);
    assert.deepEqual(all(w.s.db, "SELECT 1 FROM changes WHERE table_name='plan_item_state'"), [], name);
    assert.deepEqual(w.events(), [], name);
    assert.ok(!w.planTold(), name);
  }
});

test('a task without a link opens no part', (t) => {
  const w = world(t);
  const [id] = w.add([part('See a recipe')]);
  w.setState(id, 'done');
  w.ctx.seen.length = 0;
  w.finish(w.job(), REVERTED);
  assert.equal(w.state(id), 'done');
  assert.deepEqual(w.events(), []);
  assert.ok(!w.planTold());
});

const OTHER_ENDINGS: [string, unknown][] = [
  ...BISECT_CODES.filter((code) => code !== 'reverted').map((code): [string, unknown] => [code, done([{ code, tech: `detail of ${code}` }])]),
  ['not run', { result: { outcome: 'not_run', detail: 'no space' } }],
  ['an error', { error: 'the machine fell over' }],
  ['reverted with no revert commit', done([{ code: 'reverted', tech: 'x' }], { revert_sha: null })],
];

test('every ending other than a reverted culprit opens no part', (t) => {
  for (const [name, req] of OTHER_ENDINGS) {
    const w = world(t);
    const id = w.donePart();
    w.ctx.seen.length = 0;
    w.finish(w.job(), req);
    assert.equal(w.state(id), 'done', name);
    assert.deepEqual(w.opened(id), [], name);
    assert.deepEqual(w.events(), [], name);
    assert.ok(!w.planTold(), name);
  }
});

test('a look that finds the revert of a task merged again since then opens no part; without that merge it does', (t) => {
  for (const mergedAgain of [true, false]) {
    const w = world(t);
    if (mergedAgain) w.s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-2'").run(w.started + 5);
    const id = w.donePart();
    w.finish(w.job({ only_look: REVERT_SHA }), REVERTED);
    assert.equal(w.state(id), mergedAgain ? 'done' : 'open');
    assert.equal(w.events().length, mergedAgain ? 0 : 1);
  }
});

test('finishing the same job twice writes nothing the second time', (t) => {
  const w = world(t);
  const id = w.donePart();
  const job = w.job();
  w.finish(job, REVERTED);
  // Even a part marked done in between is not opened by the same job again.
  w.setState(id, 'done');
  const counts = () => [all(w.s.db, 'SELECT id FROM events').length, all(w.s.db, 'SELECT id FROM changes').length];
  const before = counts();
  assert.deepEqual(w.finish(job, REVERTED), { ok: true, ignored: true });
  assert.deepEqual(counts(), before);
  assert.equal(w.state(id), 'done');
});

test('a plan that holds its most open items still has the part opened', (t) => {
  const w = world(t);
  const id = w.donePart();
  w.add(Array.from({ length: PLAN_ITEMS_OPEN_MAX }, (_, i) => part(`Part ${i + 1}`, 2)));
  assert.deepEqual(w.finish(w.job(), REVERTED), { ok: true, ignored: false });
  assert.equal(w.state(id), 'open');
  assert.equal(w.events().length, 1);
});
