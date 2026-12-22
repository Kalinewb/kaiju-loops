// The Plan's routes: goals in order, the queue, ideas; every change in the undo log and told to the open screens.
// The tests build their own app around the real login and token checks, as the routes are not registered in the app yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Hono } from 'hono';
import { planRoutes } from '../server/routes/plan.ts';
import { Auth, ApiTokens } from '../server/auth.ts';
import { undo, undoableTopic } from '../server/changes.ts';
import { openDb } from '../server/db.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject, T0 } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

async function start(t: TestContext, o: { project?: boolean } = {}) {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const time = clock();
  const ctx = makeCtx(db, time);
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  planRoutes(app, ctx);
  if (o.project !== false) seedProject(db, joinMachine(db).machine_id);
  const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = { cookie }) => {
    const res = await app.request(path, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, headers: res.headers, json: await res.json() as any };
  };
  const goal = async (title: string, project?: string) => (await call('POST', '/api/goals', { title, ...(project ? { project } : {}) })).json.id as string;
  const titles = async (query = '') => (await call('GET', `/api/plan${query}`)).json.goals.map((g: any) => g.title);
  const queued = async (query = '') => (await call('GET', `/api/queue${query}`)).json.tasks as any[];
  const idea = (id: string, text: string, project: string | null = 'p1', at = T0) =>
    db.prepare('INSERT INTO ideas (id, project_id, text, created_at) VALUES (?,?,?,?)').run(id, project, text, at);
  const lines = () => one<{ n: number }>(db, 'SELECT count(*) AS n FROM changes').n;
  return { db, ctx, time, app, call, goal, titles, queued, idea, lines };
}

const secondProject = (db: ReturnType<typeof openDb>) => db.prepare('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)').run('p2', 'K', 'Kaiju', T0);

test('reading an empty plan', async (t) => {
  const s = await start(t, { project: false });
  assert.deepEqual((await s.call('GET', '/api/plan')).json, { goals: [], ideas: [], projects: [] });
  assert.deepEqual((await s.call('GET', '/api/queue')).json, { tasks: [] });
});

test('goals: added at the end, renamed, with how far each is counted from its tasks', async (t) => {
  const s = await start(t);
  const added = await s.call('POST', '/api/goals', { title: '  Live   board ' });
  assert.equal(added.status, 201);
  assert.equal(added.json.changeId, added.headers.get('x-change-id'));
  assert.deepEqual(added.json.note, { code: 'goal_added', tech: `goal ${added.json.id} added`, plain: 'Goal added.' });
  await s.goal('Run records', 'N');
  assert.deepEqual(await s.titles(), ['Live board', 'Run records']);
  assert.equal((await s.call('PATCH', `/api/goals/${added.json.id}`, { title: 'The live board' })).json.note.code, 'goal_renamed');
  let [first, second] = (await s.call('GET', '/api/plan')).json.goals;
  assert.equal(first.title, 'The live board');
  assert.deepEqual([first.project, second.project], [null, 'Notch']);
  assert.equal(first.progress.plain, 'Not started');
  s.db.prepare("UPDATE tasks SET goal_id=? WHERE id='N-1'").run(added.json.id);
  addTask(s.db, 'N-2', 2, { stage: 'merged' });
  addTask(s.db, 'N-3', 3, { stage: 'dropped' });
  s.db.prepare("UPDATE tasks SET goal_id=? WHERE id IN ('N-2','N-3')").run(added.json.id);
  [first] = (await s.call('GET', '/api/plan')).json.goals;
  assert.deepEqual([first.progress.plain, first.progress.tech, first.merged, first.total], ['1 of 2 tasks merged', '1/2 tasks merged', 1, 2]);
  // A recorded line wins over the count.
  s.db.prepare("UPDATE goals SET progress_tech='page built', progress_plain='The page is built' WHERE id=?").run(added.json.id);
  [first] = (await s.call('GET', '/api/plan')).json.goals;
  assert.deepEqual(first.progress, { tech: 'page built', plain: 'The page is built' });
});

test('goals: bad input changes nothing and says why in plain words', async (t) => {
  const s = await start(t);
  for (const title of [undefined, '   ', 7, 'x'.repeat(201)]) assert.equal((await s.call('POST', '/api/goals', { title })).status, 400, String(title));
  assert.equal((await s.call('POST', '/api/goals', { title: 'A', project: 'nope' })).status, 404);
  assert.equal((await s.call('PATCH', '/api/goals/nope', { title: 'A' })).status, 404);
  assert.equal((await s.call('POST', '/api/goals/nope/move', { dir: 'up' })).status, 404);
  const id = await s.goal('A');
  assert.equal((await s.call('POST', `/api/goals/${id}/move`, { dir: 'left' })).status, 400);
  const same = await s.call('PATCH', `/api/goals/${id}`, { title: 'A' });
  assert.deepEqual([same.status, same.json.changeId], [200, null]);
  assert.equal(s.lines(), 1);
});

test('goals: Move up and down trade places, one Undo puts the order back, and the ends stay', async (t) => {
  const s = await start(t);
  const a = await s.goal('A'), b = await s.goal('B');
  await s.goal('C');
  const before = s.lines();
  const up = await s.call('POST', `/api/goals/${b}/move`, { dir: 'up' });
  assert.equal(up.json.note.plain, 'Goal moved up.');
  assert.deepEqual(await s.titles(), ['B', 'A', 'C']);
  assert.equal(s.lines(), before + 1);
  undo(s.db, up.json.changeId);
  assert.deepEqual(await s.titles(), ['A', 'B', 'C']);
  assert.equal(undoableTopic('goal_order'), 'plan');
  await s.call('POST', `/api/goals/${a}/move`, { dir: 'down' });
  assert.deepEqual(await s.titles(), ['B', 'A', 'C']);
  const end = await s.call('POST', `/api/goals/${b}/move`, { dir: 'up' });
  assert.deepEqual([end.json.changeId, end.json.note.plain], [null, 'This goal is already first.']);
});

test('goals: goals that share a rank can still be moved, and a project view moves past what it does not show', async (t) => {
  const s = await start(t);
  secondProject(s.db);
  const a = await s.goal('A', 'N');
  await s.goal('Other', 'K');
  const c = await s.goal('C');
  s.db.prepare('UPDATE goals SET rank=0').run();
  s.db.prepare('UPDATE goals SET created_at=rowid').run();
  assert.deepEqual(await s.titles('?project=p1'), ['A', 'C']);
  const moved = await s.call('POST', `/api/goals/${c}/move`, { dir: 'up', project: 'p1' });
  assert.deepEqual(await s.titles(), ['C', 'Other', 'A']);
  assert.deepEqual(await s.titles('?project=p1'), ['C', 'A']);
  undo(s.db, moved.json.changeId);
  assert.deepEqual(await s.titles(), ['A', 'Other', 'C']);
  assert.equal((await s.call('POST', `/api/goals/${a}/move`, { dir: 'up', project: 'K' })).status, 404);
});

test('goals: undoing an add takes it off, undoing that brings it back, and never once tasks serve it', async (t) => {
  const s = await start(t);
  const added = await s.call('POST', '/api/goals', { title: 'A' });
  // A move in between does not stop the Undo.
  const b = await s.goal('B');
  await s.call('POST', `/api/goals/${b}/move`, { dir: 'up' });
  const gone = undo(s.db, added.json.changeId);
  assert.deepEqual(await s.titles(), ['B']);
  undo(s.db, gone.changeId);
  assert.deepEqual(await s.titles(), ['B', 'A']);
  const renamed = await s.call('PATCH', `/api/goals/${added.json.id}`, { title: 'A2' });
  undo(s.db, renamed.json.changeId);
  assert.deepEqual(await s.titles(), ['B', 'A']);
  const again = await s.call('POST', '/api/goals', { title: 'Used' });
  s.db.prepare("UPDATE tasks SET goal_id=? WHERE id='N-1'").run(again.json.id);
  assert.throws(() => undo(s.db, again.json.changeId), (e: any) => e.status === 409 && /Tasks already serve this goal/.test(e.message));
  assert.equal(one<{ goal_id: string }>(s.db, "SELECT goal_id FROM tasks WHERE id='N-1'").goal_id, again.json.id);
});

test('queue: ready tasks in the order they are taken, saying why when age is not the reason', async (t) => {
  const s = await start(t);
  const goal = await s.goal('A goal');
  addTask(s.db, 'N-2', 2, { priority: 'high' });
  addTask(s.db, 'N-3', 3, { kind: 'repair', priority: 'low' });
  addTask(s.db, 'N-4', 4, { priority: 'low' });
  addTask(s.db, 'N-5', 5, { priority: 'low' });
  addTask(s.db, 'N-6', 6, { stage: 'building' });
  addTask(s.db, 'N-7', 7);
  addTask(s.db, 'N-8', 8, { priority: 'low' });
  s.db.prepare('UPDATE tasks SET goal_id=? WHERE id=?').run(goal, 'N-8');
  s.db.prepare("UPDATE tasks SET severity='critical' WHERE id='N-4'").run();
  s.db.prepare('UPDATE tasks SET goal_id=? WHERE id=?').run(goal, 'N-5');
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-7'").run();
  s.db.prepare("INSERT INTO task_deps (task_id, dep_id) VALUES ('N-2','N-6')").run();
  s.db.prepare("UPDATE tasks SET priority_reason_tech='pm: blocks release', priority_reason_plain='It holds up a release.' WHERE id='N-5'").run();
  const q = await s.queued();
  assert.deepEqual(q.map((x) => x.id), ['N-3', 'N-4', 'N-5', 'N-8', 'N-2', 'N-1']);
  assert.deepEqual(q.map((x) => x.why?.plain ?? null), [
    'It repairs the main line, so it goes before everything else.',
    'It is Critical, so it goes before everything else.',
    'It holds up a release.',
    'It serves the goal "A goal".',
    'Waiting for an earlier task to be finished first.',
    null,
  ]);
  assert.equal(q[1].why.tech, 'critical, set by severity');
  assert.deepEqual([q[0].project, q[0].priority, q[0].title], ['Notch', 'low', 'Task N-3']);
  secondProject(s.db);
  assert.deepEqual(await s.queued('?project=K'), []);
});

test('queue: a task serving a goal with an empty title still says it serves a goal', async (t) => {
  const s = await start(t);
  const goal = await s.goal('Later emptied');
  s.db.prepare("UPDATE goals SET title='' WHERE id=?").run(goal);
  addTask(s.db, 'N-2', 2, { priority: 'low' });
  s.db.prepare('UPDATE tasks SET goal_id=? WHERE id=?').run(goal, 'N-2');
  const why = (await s.queued()).find((x) => x.id === 'N-2').why;
  assert.equal(why.plain, 'It serves one of your goals.');
  assert.equal(why.tech, `serves goal ${goal}`);
});

test('Top: ahead of the tasks like it, with Undo, and the screens are told', async (t) => {
  const s = await start(t);
  addTask(s.db, 'N-2', 2);
  s.db.prepare("UPDATE tasks SET stage_since=? WHERE id='N-2'").run(T0 + 1);
  const top = await s.call('POST', '/api/tasks/N-2/top');
  assert.equal(top.json.note.plain, 'It is now first in the queue.');
  assert.deepEqual((await s.queued()).map((x) => x.id), ['N-2', 'N-1']);
  assert.equal((await s.queued())[0].why.plain, 'You moved it to the top.');
  assert.deepEqual(s.ctx.seen, [{ topic: 'plan' }, { topic: 'tasks' }]);
  const twice = await s.call('POST', '/api/tasks/N-2/top', {});
  assert.equal(twice.json.changeId, null);
  // A newer change to other parts of the task does not stop the Undo, and is kept.
  s.db.prepare("UPDATE tasks SET hint='try again' WHERE id='N-2'").run();
  undo(s.db, top.json.changeId);
  assert.deepEqual((await s.queued()).map((x) => x.id), ['N-1', 'N-2']);
  assert.equal(one<{ hint: string }>(s.db, "SELECT hint FROM tasks WHERE id='N-2'").hint, 'try again');
  assert.equal(undoableTopic('tasks'), 'tasks');
});

test('Top says where the task landed when priority still comes first, and refuses what is not queued', async (t) => {
  const s = await start(t);
  addTask(s.db, 'N-2', 2, { priority: 'high' });
  addTask(s.db, 'N-3', 3, { stage: 'building' });
  const top = await s.call('POST', '/api/tasks/N-1/top');
  assert.equal(top.json.note.plain, 'It is now number 2 in the queue. Repairs, Critical tasks, your goals and priority still come first.');
  for (const id of ['N-3', 'nope']) assert.equal((await s.call('POST', `/api/tasks/${id}/top`)).status, 409, id);
  secondProject(s.db);
  assert.equal((await s.call('POST', '/api/tasks/N-2/top', { project: 'K' })).status, 409);
});

test('ideas: newest first, those of the project and of none, and no dropped or shaped ones', async (t) => {
  const s = await start(t);
  secondProject(s.db);
  s.idea('i1', 'Old', 'p1', T0);
  s.idea('i2', 'Anywhere', null, T0 + 1);
  s.idea('i3', 'Elsewhere', 'p2', T0 + 2);
  s.idea('i4', 'Gone', 'p1', T0 + 3);
  s.db.prepare("UPDATE ideas SET state='shaped' WHERE id='i4'").run();
  const list = (await s.call('GET', '/api/plan?project=N')).json.ideas;
  assert.deepEqual(list.map((i: any) => [i.text, i.project, i.state, i.status]), [['Anywhere', null, 'new', null], ['Old', 'Notch', 'new', null]]);
});

test('Shape it: the idea becomes a task to be shaped, and Undo takes both back and can do both again', async (t) => {
  const s = await start(t);
  s.idea('i1', 'Team presets\nand my own too');
  const done = await s.call('POST', '/api/ideas/i1/shape');
  assert.match(done.json.note.plain, /^The product manager is shaping it/);
  const task = () => one<Record<string, unknown> | undefined>(s.db, "SELECT id, title, body, stage, source, source_ref, seq FROM tasks WHERE source='idea'");
  assert.deepEqual({ ...task() }, { id: 'N-2', title: 'Team presets', body: 'Team presets\nand my own too', stage: 'triage', source: 'idea', source_ref: 'i1', seq: 2 });
  const shown = (await s.call('GET', '/api/plan')).json.ideas[0];
  assert.equal(shown.state, 'shaping');
  assert.equal(shown.status.tech, 'shaping · triage: N-2');
  assert.equal((await s.call('POST', '/api/ideas/i1/shape')).status, 409);
  assert.equal((await s.call('POST', '/api/ideas/i1/drop')).status, 409);
  const undone = undo(s.db, done.json.changeId);
  assert.equal(task(), undefined);
  assert.deepEqual({ ...one<object>(s.db, "SELECT state, task_ids FROM ideas WHERE id='i1'") }, { state: 'new', task_ids: '[]' });
  undo(s.db, undone.changeId);
  assert.equal(task()!.id, 'N-2');
  assert.equal(undoableTopic('idea_shape'), 'plan');
});

test('Shape it: undo is refused once work on the task has started, and nothing is lost', async (t) => {
  const s = await start(t);
  s.idea('i1', 'A');
  const done = await s.call('POST', '/api/ideas/i1/shape');
  s.db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, created_at) VALUES ('j1','role','N-2','p1',?)").run(T0);
  assert.throws(() => undo(s.db, done.json.changeId), (e: any) => e.status === 409 && /Work has already started/.test(e.message));
  assert.equal(all(s.db, "SELECT 1 FROM tasks WHERE id='N-2'").length, 1);
  assert.equal(one<{ state: string }>(s.db, "SELECT state FROM ideas WHERE id='i1'").state, 'shaping');
  // And once the task itself has moved on.
  s.db.prepare("DELETE FROM jobs").run();
  s.db.prepare("UPDATE tasks SET size='S' WHERE id='N-2'").run();
  assert.throws(() => undo(s.db, done.json.changeId), (e: any) => e.status === 409);
});

test('Shape it: an idea for no project takes the only one, or the one chosen, and asks otherwise', async (t) => {
  const none = await start(t, { project: false });
  none.idea('i1', 'A', null);
  const refused = await none.call('POST', '/api/ideas/i1/shape');
  assert.deepEqual([refused.status, refused.json.error], [409, 'Add a project first, then press "Shape it" again. Nothing was changed.']);

  const s = await start(t);
  s.idea('i1', 'x'.repeat(300), null);
  await s.call('POST', '/api/ideas/i1/shape');
  assert.equal(one<{ title: string }>(s.db, "SELECT title FROM tasks WHERE source_ref='i1'").title.length, 120);
  secondProject(s.db);
  s.idea('i2', 'B', null);
  assert.equal((await s.call('POST', '/api/ideas/i2/shape')).status, 409);
  assert.equal((await s.call('POST', '/api/ideas/i2/shape', { project: 'p2' })).status, 200);
  assert.equal(one<{ id: string }>(s.db, "SELECT id FROM tasks WHERE source_ref='i2'").id, 'K-1');
});

test('Drop: the idea leaves the list, and Undo brings it back', async (t) => {
  const s = await start(t);
  s.idea('i1', 'A');
  const dropped = await s.call('POST', '/api/ideas/i1/drop');
  assert.deepEqual(dropped.json.note, { code: 'idea_dropped', tech: 'idea i1 dropped', plain: 'Idea dropped.' });
  assert.deepEqual((await s.call('GET', '/api/plan')).json.ideas, []);
  undo(s.db, dropped.json.changeId);
  assert.equal((await s.call('GET', '/api/plan')).json.ideas[0].id, 'i1');
  assert.equal((await s.call('POST', '/api/ideas/nope/drop')).status, 404);
  assert.equal(undoableTopic('ideas'), 'plan');
});

test('changes say who made them; a read token may look but not change', async (t) => {
  const s = await start(t);
  const tokens = new ApiTokens(s.db);
  const read = { authorization: `Bearer ${tokens.create('Look', 'read').token}` };
  const operate = { authorization: `Bearer ${tokens.create('Phone', 'operate').token}` };
  assert.equal((await s.call('GET', '/api/plan', undefined, read)).status, 200);
  assert.equal((await s.call('POST', '/api/goals', { title: 'A' }, read)).status, 403);
  assert.equal((await s.call('GET', '/api/plan', undefined, {})).status, 401);
  assert.equal(s.lines(), 0);
  assert.equal((await s.call('POST', '/api/goals', { title: 'A' }, operate)).status, 201);
  assert.deepEqual({ ...one<object>(s.db, 'SELECT actor, via, table_name FROM changes') }, { actor: 'token', via: 'Phone (operate token)', table_name: 'goals' });
  assert.deepEqual(s.ctx.seen, [{ topic: 'plan' }]);
});
