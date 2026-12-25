// Using a corrected summary (server/routes/project-start.ts): a first step an earlier use made, that the new summary no
// longer has and that nobody touched, is taken off Plan in the same undo line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const FILLED = 'The summary is filled in, and its 2 first steps are goals on Plan. Nothing was started.';
const ONE_OFF = ' 1 first step of the earlier summary was taken off Plan.';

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
  const project = () => ({ ...one<{ name: string; stage: string }>(s.db, 'SELECT name, stage FROM projects WHERE id=?', id) });
  const undo = async (change: string) => {
    const r = await s.call('POST', `/api/undo/${change}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const snapshot = () => JSON.stringify(['projects', 'goals', 'changes'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  return { s, id, use, again, goals, goal, project, undo, snapshot };
}

/** Goals without their place, which an Undo of an Undo may number again. */
const set = (goals: Goal[]) => [...goals].sort((a, b) => a.id.localeCompare(b.id));

test('a step the new summary leaves out is taken off, and one Undo and its Undo go back and forth', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B']);
  const b = w.goal('B');
  const before = { goals: w.goals(), project: w.project() };

  const r = await w.use(['B', 'C']);
  assert.equal(r.note.plain, FILLED + ONE_OFF);
  assert.match(r.note.tech, /1 earlier first steps taken off/);
  assert.deepEqual(w.goal('B'), b);
  assert.equal(w.goal('C').state, 'open');
  assert.equal(w.goal('A').state, 'dropped');
  const after = { goals: w.goals(), project: w.project() };

  const redo = await w.undo(r.changeId!);
  assert.deepEqual({ goals: w.goals(), project: w.project() }, before);
  const third = await w.undo(redo);
  assert.deepEqual(set(w.goals()), set(after.goals));
  assert.deepEqual(w.project(), after.project);
  await w.undo(third);
  assert.deepEqual({ goals: w.goals(), project: w.project() }, before);
});

test('a touched goal stays exactly as it is, and a goal that was only moved is taken off', async (t) => {
  const w = await world(t);
  await w.use(['Renamed', 'Served', 'Progressed', 'Done', 'Moved']);
  const patch = async (title: string, body: unknown) => assert.equal((await w.s.call('PATCH', `/api/goals/${w.goal(title).id}`, body)).status, 200);
  w.s.db.prepare("INSERT INTO tasks (id, seq, project_id, title, goal_id, stage_since, created_at, updated_at) VALUES ('T-1',1,?,'x',?,1,1,1)").run(w.id, w.goal('Served').id);
  w.s.db.prepare("UPDATE goals SET progress_code='x', progress_tech='x', progress_plain='Half done.' WHERE title='Progressed'").run();
  await patch('Done', { state: 'done' });
  w.s.db.prepare("UPDATE goals SET rank=0 WHERE title='Moved'").run();
  await patch('Renamed', { title: 'My own name' });
  const kept = w.goals().filter((g) => g.title !== 'Moved');

  const first = await w.use(['New']);
  assert.ok(first.note.plain.endsWith(ONE_OFF), first.note.plain);
  assert.equal(w.goal('Moved').state, 'dropped');
  assert.deepEqual(w.goals().filter((g) => kept.some((k) => k.id === g.id)), kept);

  // A goal a use took off and the owner opened again is the owner's now.
  await patch('Moved', { state: 'open' });
  await w.use(['New', 'Newer']);
  assert.equal(w.goal('Moved').state, 'open');
  assert.equal(w.goal('New').state, 'open');
});

test('goals no summary made are never touched', async (t) => {
  const w = await world(t);
  const add = async (body: unknown) => assert.equal((await w.s.call('POST', '/api/goals', body)).status, 201);
  const other = (await w.s.call('POST', '/api/projects', {})).json.id as string;
  await add({ title: 'A', project: w.id });
  await add({ title: 'A' });
  await add({ title: 'A', project: other });
  const theirs = w.goals();
  await w.use(['A', 'B']);
  const r = await w.use(['C']);
  assert.ok(r.note.plain.endsWith(ONE_OFF), r.note.plain); // B alone
  assert.deepEqual(w.goals().filter((g) => theirs.some((o) => o.id === g.id)), theirs);
});

test('the goals of a use that was undone are not looked at', async (t) => {
  const w = await world(t);
  const first = (await w.use(['A', 'B'])).changeId!;
  await w.undo(first);
  const r = await w.use(['C']);
  assert.ok(!r.note.plain.includes('taken off'), r.note.plain);
  assert.deepEqual(w.goals().map((g) => [g.title, g.state]), [['C', 'open']]);
});

test('a summary that only leaves a step out has an undo line, and the same summary again writes nothing', async (t) => {
  const w = await world(t);
  await w.use(['A', 'B', 'C']);
  const two = await w.use(['A']);
  assert.ok(two.changeId);
  assert.ok(two.note.plain.endsWith(' 2 first steps of the earlier summary were taken off Plan.'), two.note.plain);
  assert.equal(w.goal('A').state, 'open');
  assert.equal(w.goal('B').state, 'dropped');
  assert.equal(w.goal('C').state, 'dropped');

  const before = w.snapshot();
  const same = await w.again();
  assert.equal(same.changeId, null);
  assert.equal(same.note.plain, words('start_talk_used_same').plain);
  assert.equal(w.snapshot(), before);
});
