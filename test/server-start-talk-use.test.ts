// Using the summary of the start talk (server/routes/project-start.ts): the draft gets its name and stage and the first
// steps become goals, nothing else is made, and one Undo takes all of it back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { START_USE_REFUSAL_CODES } from '../server/routes/project-start.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const STEPS = ['Add a recipe', 'Find a recipe'];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: STEPS, stage: 'development', assumptions: [] };
const ASKS: JobResult = { outcome: 'ok', answer: { questions: ['Who uses it?'], summary: null } };
const GIVES: JobResult = { outcome: 'ok', answer: { questions: [], summary: SUMMARY } };

/** A logged-in owner, a ready machine with a working AI provider, a goal of every project, and a draft project. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  assert.equal((await s.call('POST', '/api/goals', { title: 'Earlier goal' })).status, 201);
  const added = await s.call('POST', '/api/projects', {});
  const id = added.json.id as string;
  const addChange = added.headers.get('x-change-id')!;
  const path = `/api/projects/${id}/start-talk`;
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (result: JobResult) => finishWork(ctx, machineId, claim().id, { result });
  const send = async (body: unknown) => assert.equal((await s.call('POST', path, body)).status, 200);
  const summarize = async () => { await send({ idea: 'A place for my recipes' }); finish(GIVES); };
  const use = () => s.call('POST', `${path}/use`);
  const project = () => ({ ...one<{ name: string; stage: string }>(s.db, 'SELECT name, stage FROM projects WHERE id=?', id) });
  const goals = () => all<{ title: string; state: string; project_id: string | null }>(s.db, 'SELECT title, state, project_id FROM goals ORDER BY rank, created_at, id').map((g) => ({ ...g }));
  const undo = (change: string) => s.call('POST', `/api/undo/${change}`);
  /** Everything a use could change. */
  const snapshot = () => JSON.stringify(['projects', 'loops', 'goals', 'tasks', 'ideas', 'jobs', 'changes']
    .map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY rowid`)));
  return { s, id, addChange, path, send, finish, claim, summarize, use, project, goals, undo, snapshot };
}
type World = Awaited<ReturnType<typeof world>>;

const EARLIER = { title: 'Earlier goal', state: 'open', project_id: null };
const made = (w: World) => STEPS.map((title) => ({ title, state: 'open', project_id: w.id }));

function assertRefused(r: Reply, status: number, code: string, params: WordParams = {}) {
  const w = words(code, params);
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
  assert.notEqual(r.json.tech, r.json.error);
}

test('using the summary names the draft, sets its stage and makes the first steps goals', async (t) => {
  const w = await world(t);
  await w.summarize();
  const jobs = all(w.s.db, 'SELECT 1 FROM jobs').length;

  const r = await w.use();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.changeId, r.headers.get('x-change-id'));
  assert.equal(r.json.note.plain, 'The summary is filled in, and its 2 first steps are goals on Plan. Nothing was started.');
  assert.deepEqual(w.project(), { name: 'Recipe box', stage: 'development' });
  assert.deepEqual(w.goals(), [EARLIER, ...made(w)]);
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM ideas').length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM jobs').length, jobs);
  assert.equal(one<{ state: string }>(w.s.db, 'SELECT state FROM loops WHERE project_id=?', w.id).state, 'setting_up');
  assert.equal(one<{ setup_state: string }>(w.s.db, 'SELECT setup_state FROM projects WHERE id=?', w.id).setup_state, 'setting_up');
});

test('a name the owner typed stays, and the note says so', async (t) => {
  const w = await world(t);
  assert.equal((await w.s.call('PATCH', `/api/projects/${w.id}`, { name: 'Kitchen' })).status, 200);
  await w.summarize();
  const r = await w.use();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(w.project(), { name: 'Kitchen', stage: 'development' });
  assert.equal(r.json.note.plain, 'The summary is filled in, and its 2 first steps are goals on Plan. Nothing was started. The name you gave the project stays.');
});

test('one Undo takes the use back, and Undo of that Undo brings it back', async (t) => {
  const w = await world(t);
  await w.summarize();
  const draft = w.project();
  const used = (await w.use()).json.changeId as string;

  const undone = await w.undo(used);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(w.project(), draft);
  assert.deepEqual(w.goals(), [EARLIER]);

  const redone = await w.undo(undone.json.changeId);
  assert.equal(redone.status, 200, JSON.stringify(redone.json));
  assert.deepEqual(w.project(), { name: 'Recipe box', stage: 'development' });
  assert.deepEqual(w.goals(), [EARLIER, ...made(w)]);
  assert.equal((await w.undo(redone.json.changeId)).status, 200);
  assert.deepEqual(w.goals(), [EARLIER]);
});

test('Undo is refused when a task serves one of the goals or one was renamed', async (t) => {
  for (const [code, meddle] of [
    ['plan_goal_in_use', (w: World, goal: string) => { w.s.db.prepare("INSERT INTO tasks (id, seq, project_id, title, goal_id, stage_since, created_at, updated_at) VALUES ('T-1',1,?,'x',?,1,1,1)").run(w.id, goal); }],
    ['undo_changed_since', async (w: World, goal: string) => { assert.equal((await w.s.call('PATCH', `/api/goals/${goal}`, { title: 'Another name' })).status, 200); }],
  ] as const) {
    const w = await world(t);
    await w.summarize();
    const used = (await w.use()).json.changeId as string;
    // The second goal, so that removing the first has to be rolled back.
    const { id: goal } = one<{ id: string }>(w.s.db, 'SELECT id FROM goals WHERE title=?', STEPS[1]);
    await meddle(w, goal);
    const before = w.snapshot();
    assertRefused(await w.undo(used), 409, code, { table: 'start_use' });
    assert.equal(w.snapshot(), before, code);
  }
});

test('using it a second time makes nothing and says so', async (t) => {
  const w = await world(t);
  await w.summarize();
  await w.use();
  const before = w.snapshot();
  const r = await w.use();
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.changeId, null);
  assert.equal(r.headers.get('x-change-id'), null);
  const same = words('start_talk_used_same');
  assert.equal(r.json.note.plain, same.plain);
  assert.equal(r.json.note.tech, same.tech);
  assert.equal(w.snapshot(), before);
});

test('it is refused while there is no summary, for a finished project and for an unknown one', async (t) => {
  const w = await world(t);
  const refused = async (code: string) => {
    const before = w.snapshot();
    assertRefused(await w.use(), 409, code);
    assert.equal(w.snapshot(), before, code);
  };
  assert.deepEqual([...START_USE_REFUSAL_CODES], ['start_talk_no_summary']);
  await refused('start_talk_no_summary'); // no talk
  await w.send({ idea: 'A place for my recipes' });
  await refused('start_talk_no_summary'); // a round is waiting
  w.finish(ASKS);
  await refused('start_talk_no_summary'); // questions are open
  await w.send({ answers: ['Me.'] });
  w.finish(GIVES);
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  await refused('start_talk_project_ready');
  assertRefused(await w.s.call('POST', '/api/projects/no-such/start-talk/use'), 404, 'refusal_project_gone');
});

test('after the use is undone, Undo of the draft works as before', async (t) => {
  const w = await world(t);
  await w.summarize();
  const used = (await w.use()).json.changeId as string;
  assert.equal((await w.undo(used)).status, 200);
  const r = await w.undo(w.addChange);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(all(w.s.db, 'SELECT 1 FROM projects').length, 0);
  assert.deepEqual(w.goals(), [EARLIER]);
});
