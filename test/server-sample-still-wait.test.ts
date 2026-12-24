// A task put back in the queue of a sample project that stands still gets no turn: its card, its detail and Ask say that
// no team works on it. The sample data's own cards, real projects, the live sample and a moved project keep their words.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import { addSampleTalk } from '../server/engine/sample-talk.ts';
import type { AskAnswer, AskGroup } from '../shared/ask.ts';
import type { BoardCard } from '../shared/board.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SHOP = 'sample-northwind-shop';
const LIVE = 'sample-pocket-notes';
const STILL = {
  tech: 'waiting · sample project on a sample machine that takes no work',
  plain: 'No team works on this sample project, so this task stays where it is.',
};

async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  addSampleTalk(s.db, NOW);
  const get = async <T>(url: string): Promise<T> => {
    const r = await s.call('GET', url);
    assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.json)}`);
    return r.json as T;
  };
  const now = () => get<NowAnswer>('/api/now?since=0');
  const card = async (id: string): Promise<BoardCard> => (await now()).cards.find((c) => c.id === id)!;
  const detail = async (id: string) => (await get<{ status: { tech: string; plain: string } }>(`/api/tasks/${id}`)).status;
  const groups = async () => (await get<AskAnswer>('/api/ask?q=waiting&since=0')).groups;
  const groupOf = async (id: string): Promise<AskGroup> => (await groups()).find((g) => g.tasks.some((x) => x.id === id))!;
  return { s, now, card, detail, groups, groupOf };
}
type World = Awaited<ReturnType<typeof world>>;

const readyTasks = (w: World, project: string) =>
  all<{ id: string }>(w.s.db, "SELECT id FROM tasks WHERE project_id=? AND stage='ready' AND assignee_owner=0 ORDER BY id", project).map((t) => t.id);

async function stopAndStart(w: World, id: string) {
  assert.equal((await w.s.call('POST', `/api/tasks/${id}/stop`)).status, 200, id);
  const r = await w.s.call('POST', `/api/tasks/${id}/start`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
}

/** Card, detail and Ask all say the new sentence, in both wordings, and none speaks of a turn. */
async function saysStill(w: World, id: string) {
  const lasted = words('status_lasted', { minutes: 0 });
  const whole = { tech: `${STILL.tech} · ${lasted.tech}`, plain: `${STILL.plain} ${lasted.plain}` };
  const said = [(await w.card(id)).status, await w.detail(id), (await w.groupOf(id)).text];
  assert.deepEqual(said, [whole, whole, STILL], id);
  for (const s of said) assert.doesNotMatch(`${s.tech} ${s.plain}`, /its turn|waiting to start/, id);
}

/** Card, detail and Ask keep the usual words for a wait in the queue. */
async function waitsForTurn(w: World, id: string) {
  for (const s of [(await w.card(id)).status, await w.detail(id), (await w.groupOf(id)).text]) assert.match(s.plain, /^Waiting for its turn/, id);
}

test('a task stopped and started again on a sample project that stands still says that no team works on it', async (t) => {
  const w = await world(t);
  const [id] = readyTasks(w, SHOP);
  await stopAndStart(w, id);
  await saysStill(w, id);
});

test('the same after an answered question put the held task back in the queue', async (t) => {
  const w = await world(t);
  const open = (await w.s.call('GET', '/api/questions')).json.questions as OpenQuestion[];
  const q = open.find((x) => x.project === 'Northwind Shop' && x.taskId !== null)!;
  assert.equal((await w.s.call('POST', `/api/questions/${q.id}/answer`, { choice: 'I answered it' })).status, 200);
  assert.equal(one<{ stage: string }>(w.s.db, 'SELECT stage FROM tasks WHERE id=?', q.taskId).stage, 'ready');
  await saysStill(w, q.taskId!);
});

test('the ready-made cards of the sample data keep their status, apart from the place in the queue', async (t) => {
  const w = await world(t);
  const bare = (text: string) => text.replace(/: \d+ tasks? (is|are) ahead of it/, '').replace(/ · \d+ ahead/, '');
  const statuses = async () => new Map((await w.now()).cards.filter((c) => c.stage === 'ready').map((c) => [c.id, `${bare(c.status.tech)} | ${bare(c.status.plain)}`]));
  const before = await statuses();
  assert.ok([...before.values()].some((s) => s.includes('Waiting for its turn')));
  assert.ok([...before.values()].every((s) => !s.includes(STILL.plain)));
  const [id] = readyTasks(w, SHOP);
  await stopAndStart(w, id);
  const after = await statuses();
  before.delete(id);
  after.delete(id);
  assert.deepEqual(after, before);
});

test('with the loop stopped, the task gives the reason of the loop', async (t) => {
  const w = await world(t);
  const [id] = readyTasks(w, SHOP);
  await stopAndStart(w, id);
  w.s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id=?").run(SHOP);
  // The loop's own reason, the same in all three places.
  const why = (await w.groupOf(id)).text;
  assert.match(why.plain, /stopped|Start/i);
  for (const s of [(await w.card(id)).status, await w.detail(id)]) assert.ok(s.plain.startsWith(why.plain), s.plain);
  assert.ok(!why.plain.includes(STILL.plain) && !why.plain.includes('its turn'), why.plain);
});

test('the live sample, a moved sample project and a real project keep "Waiting for its turn"', async (t) => {
  const w = await world(t);
  const { machine_id } = joinMachine(w.s.db, 'Laptop', NOW);
  seedProject(w.s.db, machine_id);
  await stopAndStart(w, 'N-1');
  await waitsForTurn(w, 'N-1');

  assert.equal(addLiveSample(w.s.db, w.s.dir, NOW), true);
  // The live sample has no task waiting in the queue: put one there.
  w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id=(SELECT id FROM tasks WHERE project_id=? ORDER BY id LIMIT 1)").run(LIVE);
  const [live] = readyTasks(w, LIVE);
  await stopAndStart(w, live);
  await waitsForTurn(w, live);

  w.s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(machine_id, SHOP);
  const [moved] = readyTasks(w, SHOP);
  await stopAndStart(w, moved);
  await waitsForTurn(w, moved);
});

test('a task the owner keeps says so', async (t) => {
  const w = await world(t);
  const [id] = readyTasks(w, SHOP);
  await stopAndStart(w, id);
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(id);
  const kept = words('assign_owner').plain;
  assert.deepEqual([(await w.card(id)).status.plain, (await w.detail(id)).plain, (await w.groupOf(id)).text.plain], [kept, kept, kept]);
});

test('two such tasks of one project are one group in Ask, and reading changes no row of phases', async (t) => {
  const w = await world(t);
  const [first, second] = readyTasks(w, SHOP);
  await stopAndStart(w, first);
  await stopAndStart(w, second);
  const phases = () => all(w.s.db, 'SELECT * FROM phases ORDER BY rowid');
  const recorded = phases();
  const still = (await w.groups()).filter((g) => g.text.plain === 'No team works on this sample project, so these tasks stay where they are.');
  assert.equal(still.length, 1);
  assert.deepEqual(still[0].tasks.map((x) => x.id).sort(), [first, second].sort());
  await w.now();
  await w.detail(first);
  assert.deepEqual(phases(), recorded);
});
