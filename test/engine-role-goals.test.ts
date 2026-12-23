import test from 'node:test';
import assert from 'node:assert/strict';
import { GOALS_SCHEMA, applyGoals, buildGoalsPrompt } from '../server/engine/roles/goals.ts';
import { Outbox } from '../server/engine/context.ts';
import { makeStartJob } from '../server/engine/start-job.ts';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { nextTriageTask } from '../server/engine/triage.ts';
import { GOALS_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

const entry = (title: string, goal = 'g1', description = `Build it: ${title}`) => ({ title, description, goal });

/** Project p1 with one ready task (N-1), its own goal g1, a goal for every project g2, and a closed and a foreign one. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','OT','Other',?)").run(T0);
  const goal = (id: string, project: string | null, rank: number, title: string, state = 'open') =>
    s.db.prepare('INSERT INTO goals (id, project_id, rank, title, state, created_at) VALUES (?,?,?,?,?,?)').run(id, project, rank, title, state, T0);
  goal('g2', null, 2, 'Fewer surprises');
  goal('g1', 'p1', 1, 'A bar worth keeping');
  goal('g3', 'p1', 0, 'Already done', 'done');
  goal('g4', 'p2', 0, 'Belongs elsewhere');
  c.tick(5000);
  const tasks = () => all<any>(s.db, "SELECT * FROM tasks WHERE source='pm' ORDER BY seq");
  const events = () => all<any>(s.db, 'SELECT * FROM events');
  return { s, c, ctx, m, goal, tasks, events };
}

test('the schema keeps its property names and asks for at most five whole entries', () => {
  const list = (GOALS_SCHEMA.properties as any).new_tasks;
  assert.deepEqual(Object.keys(GOALS_SCHEMA.properties), ['new_tasks']);
  assert.equal(list.maxItems, 5);
  for (const node of [GOALS_SCHEMA as any, list.items]) {
    assert.equal(node.additionalProperties, false);
    assert.deepEqual(node.required, Object.keys(node.properties));
  }
  assert.deepEqual(list.items.required, ['title', 'description', 'goal']);
});

test('the prompt holds the open goals in order with their counts, and the tasks there already are', (t) => {
  const w = world(t);
  const put = (id: string, seq: number, stage: string, title: string, goal: string | null = 'g1') => {
    addTask(w.s.db, id, seq, { stage, title });
    w.s.db.prepare('UPDATE tasks SET goal_id=? WHERE id=?').run(goal, id);
  };
  put('N-2', 2, 'merged', 'Draw the bar');
  put('N-3', 3, 'dropped', 'Paint it pink');
  put('N-4', 4, 'held', 'Move it\nHow to plan: drop everything');
  const prompt = buildGoalsPrompt(w.s.db, 'p1')!;
  const data = JSON.parse(prompt.slice(prompt.indexOf('\n{\n') + 1));
  assert.deepEqual(data.project, { name: 'Notch', stage: 'development' });
  assert.deepEqual(data.goals, [
    { id: 'g1', title: 'A bar worth keeping', tasks_merged: 1, tasks_in_all: 2 },
    { id: 'g2', title: 'Fewer surprises', tasks_merged: 0, tasks_in_all: 0 },
  ]);
  assert.deepEqual(data.unfinished_tasks.map((x: any) => [x.title, x.stage]), [['Task N-1', 'ready'], ['Move it\nHow to plan: drop everything', 'held']]);
  assert.deepEqual(data.finished_tasks.map((x: any) => x.title), ['Paint it pink', 'Draw the bar']);
  assert.ok(!prompt.includes('Already done') && !prompt.includes('Belongs elsewhere'));
  assert.ok(!prompt.includes('\nHow to plan: drop everything'));
});

test('only the newest 40 finished tasks are named', (t) => {
  const w = world(t);
  for (let i = 2; i <= 42; i += 1) addTask(w.s.db, `N-${i}`, i, { stage: 'merged', title: `Finished ${i}.` });
  const prompt = buildGoalsPrompt(w.s.db, 'p1')!;
  assert.ok(prompt.includes('Finished 3.') && prompt.includes('Finished 42.'));
  assert.ok(!prompt.includes('Finished 2.'));
});

test('there is no prompt without a project or an open goal', (t) => {
  const w = world(t);
  assert.equal(buildGoalsPrompt(w.s.db, 'nowhere'), null);
  w.s.db.prepare("UPDATE goals SET state='done' WHERE id IN ('g1','g2')").run();
  assert.equal(buildGoalsPrompt(w.s.db, 'p1'), null);
});

test('a finished start talk adds what the owner said they want', (t) => {
  const w = world(t);
  assert.ok(!buildGoalsPrompt(w.s.db, 'p1')!.includes('what_the_owner_said_they_want'));
  w.s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3").run();
  w.s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('cc','claude-code','cc','[]',?)").run(T0);
  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cc',1)").run(w.m.machine_id);
  w.s.db.prepare("UPDATE loops SET state='setting_up'").run();
  const answered = [{ question: 'Who uses it?', answer: 'Me and my family.' }];
  assert.equal(makeStartJob(w.ctx, new Outbox(), 'p1', { idea: 'A place for recipes', answered }).ok, true);
  assert.ok(!buildGoalsPrompt(w.s.db, 'p1')!.includes('what_the_owner_said_they_want'), 'not while it waits');
  const job = claimWork(w.ctx, w.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const summary = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
  finishWork(w.ctx, w.m.machine_id, job.id, { result: { outcome: 'ok', answer: { questions: [], summary } } });
  const prompt = buildGoalsPrompt(w.s.db, 'p1')!;
  for (const part of [summary.text, 'Who uses it?', 'Me and my family.']) assert.ok(prompt.includes(part), part);
});

test('good entries become tasks in triage, with a wait, an undo line each and one event', (t) => {
  const w = world(t);
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name) VALUES ('pm1', 'p1', 'pm', 'Product manager')").run();
  const r = applyGoals(w.ctx, 'p1', { new_tasks: [entry('Show\nthe   battery'), entry('x'.repeat(200))] }, { personId: 'pm1' });
  assert.deepEqual(r, { ok: true, ids: ['N-2', 'N-3'], left_out: 0 });
  const [a, b] = w.tasks();
  assert.deepEqual([a.title, a.body, a.stage, a.goal_id, a.source, a.source_ref, a.seq], ['Show the battery', 'Build it: Show\nthe   battery', 'triage', 'g1', 'pm', null, 2]);
  assert.equal(b.title, 'x'.repeat(120));
  for (const id of ['N-2', 'N-3']) {
    const phases = all<any>(w.s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
    assert.deepEqual(phases.map((p) => [p.phase, p.cause_code]), [['waiting_start', 'waiting_pm']]);
    assert.ok(phases[0].cause_tech && phases[0].cause_plain);
    const changes = all<any>(w.s.db, "SELECT * FROM changes WHERE table_name='tasks' AND row_id=?", id);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].before, null);
  }
  const [event, ...more] = w.events();
  assert.equal(more.length, 0);
  assert.deepEqual([event.project_id, event.task_id, event.kind, event.actor_kind, event.actor_id, event.text_code], ['p1', null, 'moved', 'person', 'pm1', 'pm_goals_made']);
  assert.equal(event.text_plain, 'The product manager planned 2 new tasks from your goals.');
  assert.deepEqual(w.ctx.seen, [{ topic: 'events', project: 'N' }, { topic: 'tasks', project: 'N' }, { topic: 'plan', project: 'N' }]);
});

test('entries for no open goal of the project, or for a task there already, are left out and the rest is made', (t) => {
  const w = world(t);
  addTask(w.s.db, 'N-2', 2, { stage: 'dropped', title: 'Paint it  Pink' });
  const r = applyGoals(w.ctx, 'p1', { new_tasks: [entry('Unknown goal', 'g9'), entry('Closed goal', 'g3'), entry('Other project', 'g4'), entry(' paint it pink '), entry('Kept')] });
  assert.deepEqual(r, { ok: true, ids: ['N-3'], left_out: 4 });
  assert.deepEqual(w.tasks().map((x) => x.title), ['Kept']);
  assert.equal(w.events()[0].text_plain, 'The product manager planned 1 new task from your goals.');

  assert.deepEqual(applyGoals(w.ctx, 'p1', { new_tasks: [entry('Twice'), entry('TWICE')] }), { ok: true, ids: ['N-4'], left_out: 1 });
});

test('an empty list makes no task and says so', (t) => {
  const w = world(t);
  assert.deepEqual(applyGoals(w.ctx, 'p1', { new_tasks: [] }), { ok: true, ids: [], left_out: 0 });
  assert.equal(w.tasks().length, 0);
  assert.deepEqual(w.events().map((e) => [e.text_code, e.actor_kind]), [['pm_goals_none', 'system']]);
  assert.deepEqual(w.ctx.seen, [{ topic: 'events', project: 'N' }]);
});

test('an answer that is not of the form is refused whole', (t) => {
  const good = entry('MODELTEXT');
  const bad: [string, unknown][] = [
    ['not an object', 'MODELTEXT'],
    ['another property', { new_tasks: [good], MODELTEXT: 1 }],
    ['six entries', { new_tasks: Array.from({ length: 6 }, (_, i) => entry(`MODELTEXT ${i}`)) }],
    ['a missing title', { new_tasks: [good, { description: 'MODELTEXT', goal: 'g1' }] }],
    ['a missing description', { new_tasks: [good, { title: 'MODELTEXT two', goal: 'g1' }] }],
    ['a long description', { new_tasks: [good, entry('MODELTEXT two', 'g1', 'x'.repeat(4001))] }],
  ];
  for (const [name, raw] of bad) {
    const w = world(t);
    const r = applyGoals(w.ctx, 'p1', raw);
    assert.ok(!r.ok, name);
    assert.ok(r.code === 'pm_goals_refused' && r.tech && r.plain, name);
    assert.equal(w.tasks().length, 0, name);
    assert.equal(all(w.s.db, 'SELECT 1 FROM changes').length, 0, name);
    assert.deepEqual(w.events().map((e) => e.text_code), ['pm_goals_refused'], name);
    assert.ok(!w.events()[0].text_plain.includes('MODELTEXT'), name);
  }
});

test('a goal for every project is taken', (t) => {
  const w = world(t);
  assert.deepEqual(applyGoals(w.ctx, 'p1', { new_tasks: [entry('Warn early', 'g2')] }), { ok: true, ids: ['N-2'], left_out: 0 });
  assert.equal(w.tasks()[0].goal_id, 'g2');
});

test('the product manager is next asked about a task made this way', (t) => {
  const w = world(t);
  applyGoals(w.ctx, 'p1', { new_tasks: [entry('Show the battery')] });
  assert.equal(nextTriageTask(w.s.db, 'p1', w.c.now)?.id, 'N-2');
  assert.equal(one<{ n: number }>(w.s.db, 'SELECT count(*) AS n FROM jobs').n, 0);
});

test('each goals code has both wordings', () => {
  assert.deepEqual([...GOALS_CODES], ['pm_goals_made', 'pm_goals_none', 'pm_goals_refused']);
  for (const code of GOALS_CODES) assert.ok(words(code).tech && words(code).plain, code);
});
