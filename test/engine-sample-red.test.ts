// Sample data: Northwind Shop's main line is red, with its repair in the tests and a task that waits for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addSampleProjects, removeSampleData } from '../server/engine/sample-projects.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { boardColumns } from '../shared/board.ts';
import type { NowAnswer } from '../shared/now.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SINCE = new Date(NOW).setHours(0, 0, 0, 0);
const WAITING = 'Show the opening hours on the contact page';

async function served(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  const get = async (path: string) => {
    const r = await s.call('GET', path);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const now = async (query = ''): Promise<NowAnswer> => get(`/api/now?since=${SINCE}${query}`);
  return { s, get, now };
}

const repairId = (db: DatabaseSync) => one<{ id: string }>(db, "SELECT id FROM tasks WHERE project_id='sample-northwind-shop' AND kind='repair'").id;

test('Now has one red line, Northwind Shop\'s, and its why names the repair', async (t) => {
  const { now } = await served(t);
  const { red } = await now();
  assert.equal(red.length, 1);
  assert.equal(red[0].projectName, 'Northwind Shop');
  assert.match(red[0].status.plain, /tests fail.*main line/i);
  assert.match(red[0].why.plain, /Repair the main line/);
});

test('the repair is a critical card in the tests column, with a person and a plain reason', async (t) => {
  const { s, get, now } = await served(t);
  const id = repairId(s.db);
  const columns = boardColumns((await now()).cards, SINCE);
  const column = columns.find((c) => c.cards.some((card) => card.id === id))!;
  assert.equal(column.name, 'Tests');
  assert.equal(column.cards.find((c) => c.id === id)!.priority, 'critical');
  const detail = await get(`/api/tasks/${id}`);
  const recorded = one<{ person: string | null; plain: string | null }>(s.db,
    'SELECT assignee_person_id AS person, assign_reason_plain AS plain FROM tasks WHERE id=?', id);
  assert.ok(recorded.person, 'no person');
  assert.ok(detail.assignees.some((a: { value: string }) => a.value === recorded.person), 'the detail does not offer the person');
  assert.ok(recorded.plain, 'no recorded reason');
  assert.equal(detail.reason.plain, recorded.plain);
  const open = all<{ phase: string }>(s.db, 'SELECT phase FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  assert.deepEqual(open.map((p) => p.phase), ['tests']);
});

test('the waiting card says the tests fail on Northwind Shop\'s main line', async (t) => {
  const { now } = await served(t);
  const card = (await now()).cards.find((c) => c.title === WAITING)!;
  assert.equal(card.stage, 'ready');
  assert.match(card.status.plain, /^Waiting because the tests fail on Northwind Shop's main line since /);
});

test('Ledger API has no red line', async (t) => {
  const { now } = await served(t);
  assert.deepEqual((await now('&project=sample-ledger-api')).red, []);
});

test('removing the sample data leaves the counts and a real project\'s red main line as they were', () => {
  const s = setup();
  try {
    seedPresets(s.db);
    const { machine_id } = joinMachine(s.db);
    seedProject(s.db, machine_id);
    s.db.prepare("UPDATE projects SET red_since=?, red_code='red_main_development', red_tech='red', red_plain='The tests fail.', red_plain_by='template'").run(NOW);
    const real = () => all(s.db, "SELECT * FROM projects WHERE id NOT LIKE 'sample-%'");
    const counts = () => ['batches', 'tasks', 'events', 'changes'].map((name) => one<{ n: number }>(s.db, `SELECT count(*) AS n FROM ${name}`).n);
    const before = { projects: real(), counts: counts() };
    addSampleProjects(s.db, NOW);
    addSampleBoard(s.db, NOW);
    assert.equal(counts()[0], before.counts[0] + 1);
    assert.equal(removeSampleData(s.db), true);
    assert.deepEqual(counts(), before.counts);
    assert.deepEqual(real(), before.projects);
  } finally {
    s.close();
  }
});
