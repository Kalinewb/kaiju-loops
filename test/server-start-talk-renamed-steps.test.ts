// Using a summary again (server/routes/project-start.ts): a first step whose goal an earlier use made and the owner has
// renamed and kept open is not added a second time under its old title.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const filled = (steps: number) => `The summary is filled in, and its ${steps} first steps are goals on Plan. Nothing was started.`;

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
  const undo = async (change: string) => {
    const r = await s.call('POST', `/api/undo/${change}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const snapshot = () => JSON.stringify(['projects', 'goals', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  const titled = (title: string) => goals().filter((g) => g.title === title);
  return { s, id, use, again, goals, goal, titled, patch, undo, snapshot };
}

/** A first use of 'A' and 'B', after which the owner renames the goal of 'A'. */
async function renamedWorld(t: test.TestContext) {
  const w = await world(t);
  await w.use(['A', 'B']);
  await w.patch('A', { title: 'My own name' });
  return { ...w, mine: w.goal('My own name') };
}

test('the same summary again after renaming a step writes nothing', async (t) => {
  const w = await renamedWorld(t);
  const before = w.snapshot();
  const r = await w.again();
  assert.equal(r.changeId, null);
  assert.equal(r.note.plain, words('start_talk_used_same').plain);
  assert.equal(w.snapshot(), before);
});

test('a corrected summary adds only the new step and counts the renamed one', async (t) => {
  const w = await renamedWorld(t);
  const r = await w.use(['A', 'B', 'C']);
  assert.equal(r.note.plain, filled(3));
  assert.match(r.note.tech, /1 goals added for 3 first steps/);
  assert.doesNotMatch(r.note.tech, /left out|taken off/);
  assert.deepEqual(w.titled('A'), []);
  assert.deepEqual(w.goal('My own name'), w.mine);
  assert.equal(w.goals().length, 3);
  assert.equal(w.goal('C').state, 'open');
});

test('Undo of that use, and its Undo, never touch the renamed goal', async (t) => {
  const w = await renamedWorld(t);
  const r = await w.use(['A', 'B', 'C']);
  const redo = await w.undo(r.changeId!);
  assert.deepEqual(w.titled('C'), []);
  assert.deepEqual(w.titled('A'), []);
  assert.deepEqual(w.goal('My own name'), w.mine);
  await w.undo(redo);
  assert.equal(w.goal('C').state, 'open');
  assert.deepEqual(w.titled('A'), []);
  assert.deepEqual(w.goal('My own name'), w.mine);
});

test('a goal renamed to the title of another step stands for that step, and the old step is made', async (t) => {
  const w = await world(t);
  await w.use(['A']);
  await w.patch('A', { title: 'B' });
  const mine = w.goal('B');
  const r = await w.use(['A', 'B']);
  assert.equal(r.note.plain, filled(2));
  assert.deepEqual(w.titled('B'), [mine]);
  assert.equal(w.goal('A').state, 'open');
  assert.notEqual(w.goal('A').id, mine.id);
  assert.equal((await w.again()).changeId, null);
});

test('a goal renamed, finished and opened again counts as open', async (t) => {
  const w = await renamedWorld(t);
  await w.patch('My own name', { state: 'done' });
  await w.patch('My own name', { state: 'open' });
  const r = await w.use(['A', 'B', 'C']);
  assert.equal(r.note.plain, filled(3));
  assert.deepEqual(w.titled('A'), []);
  assert.deepEqual(w.goal('My own name'), w.mine);
});

test('after the first use was undone, the step is made as before', async (t) => {
  const w = await world(t);
  const first = (await w.use(['A', 'B'])).changeId!;
  await w.undo(first);
  const r = await w.again();
  assert.equal(r.note.plain, filled(2));
  assert.deepEqual(w.titled('A').map((g) => g.state), ['open']);
});

test('a renamed goal whose step the new summary leaves out stays open', async (t) => {
  const w = await renamedWorld(t);
  const r = await w.use(['B', 'C']);
  assert.equal(r.note.plain, filled(2));
  assert.deepEqual(w.goal('My own name'), w.mine);
});

test('a goal the owner typed by hand and renamed does not hold that step back', async (t) => {
  const w = await world(t);
  assert.equal((await w.s.call('POST', '/api/goals', { title: 'A', project: w.id })).status, 201);
  await w.use(['A', 'B']);
  await w.patch('A', { title: 'My own name' });
  const r = await w.again();
  assert.ok(r.changeId);
  assert.equal(w.goal('A').state, 'open');
  assert.equal(w.goal('My own name').state, 'open');
});
