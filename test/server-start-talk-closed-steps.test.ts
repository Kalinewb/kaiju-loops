// Using a summary again (server/routes/project-start.ts): a first step whose goal an earlier use made and the owner has
// finished or dropped since is not added again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const FILLED = 'The summary is filled in, and its 2 first steps are goals on Plan. Nothing was started.';
const ONE_CLOSED = ' 1 first step you had already finished or dropped was not added again.';
const TWO_CLOSED = ' 2 first steps you had already finished or dropped were not added again.';

type Goal = { id: string; title: string; state: string; project_id: string | null };

/** A logged-in owner, a ready machine with a working AI provider, and a draft project whose talk can be summed up. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const path = `/api/projects/${id}/start-talk`;
  let asked = false;
  /** Sends the idea, or changes its one answer, and gets a summary with these first steps; then uses it. */
  const use = async (steps: string[]) => {
    const send = async (body: unknown) => assert.equal((await s.call('POST', path, body)).status, 200);
    const finish = (answer: unknown) => finishWork(ctx, machineId, claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!.id, { result: { outcome: 'ok', answer } });
    const summary = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: steps, stage: 'development', assumptions: [] };
    if (!asked) {
      await send({ idea: 'A place for my recipes' });
      finish({ questions: ['Who uses it?'], summary: null });
      await send({ answers: ['Me.'] });
      asked = true;
    } else await send({ change: { question: 'Who uses it?', answer: steps.join(', ') } });
    finish({ questions: [], summary });
    return again();
  };
  const again = async () => {
    const r = await s.call('POST', `${path}/use`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as { changeId: string | null; note: { tech: string; plain: string } };
  };
  const goals = () => all<Goal>(s.db, 'SELECT id, title, state, project_id FROM goals ORDER BY rank, created_at, id').map((g) => ({ ...g }));
  const goal = (title: string) => ({ ...one<Goal>(s.db, 'SELECT id, title, state, project_id FROM goals WHERE title=? AND project_id=?', title, id) });
  const patch = async (title: string, body: unknown) => assert.equal((await s.call('PATCH', `/api/goals/${goal(title).id}`, body)).status, 200);
  const project = () => ({ ...one<{ name: string; stage: string }>(s.db, 'SELECT name, stage FROM projects WHERE id=?', id) });
  const undo = async (change: string) => {
    const r = await s.call('POST', `/api/undo/${change}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const snapshot = () => JSON.stringify(['projects', 'goals', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  const titled = (title: string) => goals().filter((g) => g.title === title);
  return { s, id, use, again, goals, goal, titled, patch, project, undo, snapshot };
}

/** Goals without their place, which an Undo of an Undo may number again. */
const set = (goals: Goal[]) => [...goals].sort((a, b) => a.id.localeCompare(b.id));


test('a step whose goal was marked done is not made again', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B']);
  await w.patch('A', { state: 'done' });
  const done = w.goal('A');
  const r = await w.use(['A', 'B', 'C']);
  assert.equal(r.note.plain, FILLED + ONE_CLOSED);
  assert.match(r.note.tech, /1 goals added for 2 first steps, .*, 1 already closed first steps left out$/);
  assert.deepEqual(w.titled('A'), [done]);
  assert.equal(w.goal('C').state, 'open');
});

test('a dropped goal, and one renamed and then marked done, are not made again', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B', 'C']);
  await w.patch('A', { state: 'dropped' });
  const id = w.goal('B').id;
  await w.patch('B', { title: 'My own name' });
  await w.patch('My own name', { state: 'done' });
  const before = w.goals();
  const r = await w.use(['A', 'B', 'C', 'D']);
  assert.equal(r.note.plain, FILLED + TWO_CLOSED);
  assert.deepEqual(w.goals().filter((g) => g.title !== 'D'), before);
  assert.equal(w.goal('My own name').id, id);
  assert.deepEqual(w.titled('B'), []);
});

test('the same summary again after closing a step writes nothing', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B']);
  await w.patch('A', { state: 'done' });
  const before = w.snapshot();
  const r = await w.again();
  assert.equal(r.changeId, null);
  assert.equal(r.note.plain, words('start_talk_used_same').plain);
  assert.equal(w.snapshot(), before);
});

test('a step that an earlier use took off is made again', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B']);
  await w.use(['B']);
  const r = await w.use(['A', 'B']);
  assert.equal(r.note.plain, FILLED);
  assert.deepEqual(w.titled('A').map((g) => g.state).sort(), ['dropped', 'open']);
});

test('after the first use was undone, the step is made again', async (t) => {
  const w = await world(t);
  const first = (await w.use(['A', 'B'])).changeId!;
  await w.undo(first);
  const r = await w.again();
  assert.equal(r.note.plain, FILLED);
  assert.deepEqual(w.titled('A').map((g) => g.state), ['open']);
});

test('a goal the owner opened again counts as open', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B']);
  await w.patch('A', { state: 'done' });
  await w.patch('A', { state: 'open' });
  const r = await w.use(['A', 'B', 'C']);
  assert.ok(!r.note.plain.includes('not added again'), r.note.plain);
  assert.equal(w.titled('A').length, 1);
  assert.equal(w.goal('A').state, 'open');
});

test('Undo of the second use, and its Undo, never touch the closed goal', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B']);
  await w.patch('A', { state: 'done' });
  const done = w.goal('A');
  const r = await w.use(['A', 'B', 'C']);

  const redo = await w.undo(r.changeId!);
  assert.deepEqual(w.titled('C'), []);
  assert.deepEqual(w.goal('A'), done);
  await w.undo(redo);
  assert.equal(w.goal('C').state, 'open');
  assert.deepEqual(w.goal('A'), done);
  // The use that stands again still knows the step is closed.
  const after = await w.use(['A', 'C']);
  assert.ok(after.note.plain.includes(ONE_CLOSED), after.note.plain);
  assert.deepEqual(w.titled('A'), [done]);
});

test('with every step closed the note names no goals, in the singular and the plural', async (t) => {
  for (const [steps, last] of [[['A'], ONE_CLOSED], [['A', 'B'], TWO_CLOSED]] as const) {
    const w = await world(t);
    await w.use([...steps]);
    for (const step of steps) await w.patch(step, { state: 'done' });
    w.s.db.prepare("UPDATE projects SET stage='maintained' WHERE id=?").run(w.id);
    const r = await w.again();
    assert.ok(r.changeId);
    assert.equal(r.note.plain, `The summary is filled in. Nothing was started.${last}`);
    assert.equal(w.project().stage, 'development');
  }
});
