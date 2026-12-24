// The line that the owner's Start writes into a task's history: on a sample project that stands still it promises no turn
// and reads as the reply does. Real projects, the live sample and a moved sample project keep the usual line.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SHOP = 'sample-northwind-shop';
const LEDGER = 'sample-ledger-api';
const LIVE = 'sample-pocket-notes';

interface Line { id: string; kind: string; actor_kind: string; text_code: string; text_tech: string; text_plain: string; data: string }

async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  return s;
}

type Server = Awaited<ReturnType<typeof world>>;

/** Stops and starts a ready task of the project. Returns its id, the reply and the history lines that the Start wrote. */
async function stopAndStart(s: Server, project: string) {
  const found = s.db.prepare("SELECT id FROM tasks WHERE project_id=? AND stage='ready' ORDER BY id LIMIT 1").get(project) as { id: string } | undefined;
  assert.ok(found, `${project}: no ready task`);
  const id = found.id;
  assert.equal((await s.call('POST', `/api/tasks/${id}/stop`)).status, 200, project);
  const earlier = new Set(all<Line>(s.db, 'SELECT id FROM events WHERE task_id=?', id).map((e) => e.id));
  const reply = await s.call('POST', `/api/tasks/${id}/start`);
  assert.equal(reply.status, 200, `${project}: ${JSON.stringify(reply.json)}`);
  const written = all<Line>(s.db, 'SELECT * FROM events WHERE task_id=?', id).filter((e) => !earlier.has(e.id));
  return { id, reply: reply.json, written };
}

/** The Start wrote exactly one line, with this code and its two wordings, and nothing else about it changed. */
function oneLine(written: Line[], code: 'task_started' | 'task_started_sample', project: string) {
  assert.equal(written.length, 1, project);
  const [line] = written;
  const w = words(code);
  assert.ok(w.tech && w.plain, code);
  assert.deepEqual([line.text_code, line.text_tech, line.text_plain], [code, w.tech, w.plain], project);
  assert.equal(line.kind, 'moved', project);
  assert.equal(line.actor_kind, 'owner', project);
  assert.deepEqual(JSON.parse(line.data), { from: 'held', to: 'ready', by: 'owner' }, project);
}

test('on a sample project that stands still, the history line after Start reads as the reply does', async (t) => {
  const s = await world(t);
  for (const project of [SHOP, LEDGER]) {
    const { reply, written } = await stopAndStart(s, project);
    oneLine(written, 'task_started_sample', project);
    assert.equal(written[0].text_plain, reply.note.plain, project);
    assert.doesNotMatch(written[0].text_plain, /its turn/, project);
  }
});

test('a real project, the live sample and a moved sample project keep the usual history line', async (t) => {
  const s = await world(t);
  const { machine_id } = joinMachine(s.db);
  seedProject(s.db, machine_id);
  oneLine((await stopAndStart(s, 'p1')).written, 'task_started', 'p1');

  assert.equal(addLiveSample(s.db, s.dir, NOW), true);
  // The live sample has no task waiting in the queue: put one there.
  s.db.prepare("UPDATE tasks SET stage='ready' WHERE id=(SELECT id FROM tasks WHERE project_id=? ORDER BY id LIMIT 1)").run(LIVE);
  oneLine((await stopAndStart(s, LIVE)).written, 'task_started', LIVE);

  s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(machine_id, LEDGER);
  oneLine((await stopAndStart(s, LEDGER)).written, 'task_started', LEDGER);
});

test('Undo of that Start holds the task again', async (t) => {
  const s = await world(t);
  const { id, reply } = await stopAndStart(s, SHOP);
  assert.equal((await s.call('POST', `/api/undo/${reply.changeId}`)).status, 200);
  assert.equal(one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage, 'held');
  const open = all<{ phase: string; cause_code: string }>(s.db, 'SELECT phase, cause_code FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  assert.deepEqual(open.map((p) => [p.phase, p.cause_code]), [['held', 'held_stopped']]);
});
