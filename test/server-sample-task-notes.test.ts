// A hint, Start and "The lead decides" on a sample project that stands still promise no attempt and no turn: no team works
// on it. The change and its Undo are as everywhere; real projects, the live sample and a moved sample keep the old notes.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import { words } from '../shared/words.ts';
import { joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SHOP = 'sample-northwind-shop';
const LEDGER = 'sample-ledger-api';
const LIVE = 'sample-pocket-notes';
const OLD = { hint: 'hint_saved', same: 'hint_same', start: 'task_started', auto: 'assign_auto' } as const;
const STILL = { hint: 'hint_saved_sample', same: 'hint_same_sample', start: 'task_started_sample', auto: 'assign_auto_sample' } as const;

async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  return s;
}

type Server = Awaited<ReturnType<typeof world>>;

/** Does all four on a ready task of the project, checks each note, that each change is made, and that each Undo works. */
async function fourReplies(s: Server, project: string, expect: typeof OLD | typeof STILL) {
  const found = s.db.prepare("SELECT id FROM tasks WHERE project_id=? AND stage='ready' ORDER BY id LIMIT 1").get(project) as { id: string } | undefined;
  assert.ok(found, `${project}: no ready task`);
  const id = found.id;
  const task = () => one<{ stage: string; hint: string | null; assignee_owner: number; assign_reason_code: string | null }>(
    s.db, 'SELECT stage, hint, assignee_owner, assign_reason_code FROM tasks WHERE id=?', id);
  const post = async (what: string, body?: unknown) => {
    const r = await s.call('POST', `/api/tasks/${id}/${what}`, body);
    assert.equal(r.status, 200, `${project} ${what}: ${JSON.stringify(r.json)}`);
    return r.json;
  };
  const answers = (json: any, code: (typeof OLD)[keyof typeof OLD] | (typeof STILL)[keyof typeof STILL]) => {
    const w = words(code);
    assert.deepEqual(json.note, { code, tech: w.tech, plain: w.plain }, project);
  };
  const undo = async (change: string) => assert.equal((await s.call('POST', `/api/undo/${change}`)).status, 200, project);

  const before = task();
  const hinted = await post('hint', { text: 'Look at the parser first' });
  answers(hinted, expect.hint);
  assert.equal(task().hint, 'Look at the parser first');
  const again = await post('hint', { text: 'Look at the parser first' });
  answers(again, expect.same);
  assert.equal(again.changeId, null);
  await undo(hinted.changeId);
  assert.equal(task().hint, before.hint);

  await post('stop');
  assert.equal(task().stage, 'held');
  const started = await post('start');
  answers(started, expect.start);
  assert.equal(task().stage, 'ready');
  assert.ok(s.db.prepare('SELECT 1 FROM events WHERE task_id=? AND text_code=?').get(id, expect.start), `${project}: the history line stays`);
  await undo(started.changeId);
  assert.equal(task().stage, 'held');
  await post('start');

  await post('assign', { to: 'owner' });
  const auto = await post('assign', { to: 'auto' });
  answers(auto, expect.auto);
  assert.equal(task().assignee_owner, 0);
  assert.equal(task().assign_reason_code, null);
  await undo(auto.changeId);
  assert.equal(task().assignee_owner, 1);
  assert.equal(task().assign_reason_code, 'assign_owner');
}

test('a sample project that stands still promises no attempt and no turn', async (t) => {
  const s = await world(t);
  await fourReplies(s, SHOP, STILL);
  await fourReplies(s, LEDGER, STILL);
});

test('a real project, the live sample and a moved sample project answer as before', async (t) => {
  const s = await world(t);
  const { machine_id } = joinMachine(s.db);
  seedProject(s.db, machine_id);
  await fourReplies(s, 'p1', OLD);

  assert.equal(addLiveSample(s.db, s.dir, NOW), true);
  // The live sample has no task waiting in the queue: put one there.
  s.db.prepare("UPDATE tasks SET stage='ready' WHERE id=(SELECT id FROM tasks WHERE project_id=? ORDER BY id LIMIT 1)").run(LIVE);
  await fourReplies(s, LIVE, OLD);

  s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(machine_id, LEDGER);
  await fourReplies(s, LEDGER, OLD);
});

test('none of the new plain texts speaks of a next attempt or a turn', () => {
  for (const code of Object.values(STILL)) {
    assert.doesNotMatch(words(code).plain, /next attempt|its turn/, code);
    assert.ok(words(code).tech, code);
  }
});
