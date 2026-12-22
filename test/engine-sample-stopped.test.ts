// The sample projects that no computer works on: their loops say 'stopped', Start and Stop act at once, and data filled
// earlier with a loop 'stopping' for ever is put right. Real projects and the live sample still finish what they started.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addSampleBoard } from '../server/engine/sample-board.ts';
import { addLiveSample, startLiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects } from '../server/engine/sample-projects.ts';
import type { StreamMessage } from '../shared/api.ts';
import { words } from '../shared/words.ts';
import { addTask, all, joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = new Date(2031, 4, 14, 12, 0).getTime();
const SHOP = 'sample-northwind-shop';
const LEDGER = 'sample-ledger-api';
const LIVE = 'sample-pocket-notes';

async function world(t: TestContext) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  addSampleProjects(s.db, NOW);
  addSampleBoard(s.db, NOW);
  const loop = async (id: string) => (await s.call('GET', '/api/loops')).json.loops.find((l: { project_id: string }) => l.project_id === id);
  const press = async (id: string, what: 'start' | 'stop') => {
    const r = await s.call('POST', `/api/loops/${id}/${what}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return { state: r.json.state as string, change: r.headers.get('x-change-id') };
  };
  const undo = async (change: string | null) => {
    const r = await s.call('POST', `/api/undo/${change}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const started = (id: string) => one<{ n: number }>(s.db, "SELECT count(*) AS n FROM tasks WHERE project_id=? AND stage IN ('building','tests','review','merging')", id).n;
  return { s, loop, press, undo, started };
}

test('after a fill, Ledger API is stopped and says it is ready to start, in both wordings', async (t) => {
  const { loop } = await world(t);
  const ledger = await loop(LEDGER);
  const w = words('loop_stopped_ready');
  assert.equal(ledger.state, 'stopped');
  assert.equal(ledger.reason.plain, 'Stopped: ready to start.');
  assert.equal(ledger.reason.tech, w.tech);
});

test('Start and Stop act at once on Ledger API although it has started tasks, and each can be undone', async (t) => {
  const { loop, press, undo, started } = await world(t);
  assert.ok(started(LEDGER) > 0);
  const start = await press(LEDGER, 'start');
  assert.equal(start.state, 'running');
  await undo(start.change);
  assert.equal((await loop(LEDGER)).state, 'stopped');
  await press(LEDGER, 'start');
  const stop = await press(LEDGER, 'stop');
  assert.equal(stop.state, 'stopped');
  await undo(stop.change);
  assert.equal((await loop(LEDGER)).state, 'running');
});

test('Stop on Northwind Shop gives stopped at once', async (t) => {
  const { press, started } = await world(t);
  assert.ok(started(SHOP) > 0);
  assert.equal((await press(SHOP, 'stop')).state, 'stopped');
});

test('a real project, the live sample and a moved sample project still finish what they started', async (t) => {
  const { s, press } = await world(t);
  const { machine_id } = joinMachine(s.db);

  seedProject(s.db, machine_id);
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  assert.equal((await press('p1', 'stop')).state, 'stopping');

  assert.equal(addLiveSample(s.db, s.dir, NOW), true);
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id=(SELECT id FROM tasks WHERE project_id=? LIMIT 1)").run(LIVE);
  assert.equal((await press(LIVE, 'stop')).state, 'stopping');

  s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(machine_id, SHOP);
  assert.equal((await press(SHOP, 'stop')).state, 'stopping');
});

test('data filled earlier is put right by the first step of the live sample', async (t) => {
  const { s, loop } = await world(t);
  const w = words('loop_stopping');
  s.db.prepare("UPDATE loops SET state='stopping', state_reason_code=?, state_reason_tech=?, state_reason_plain=?, state_reason_plain_by='template' WHERE project_id=?")
    .run(w.code, w.tech, w.plain, LEDGER);
  // A reason other than "stopping" stays true and is kept.
  const finished = words('loop_finished', {});
  s.db.prepare("UPDATE loops SET state='stopping', state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE project_id=?")
    .run(finished.code, finished.tech, finished.plain, SHOP);
  seedProject(s.db, joinMachine(s.db).machine_id);
  s.db.prepare("UPDATE tasks SET stage='building' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2);
  s.db.prepare("UPDATE loops SET state='stopping' WHERE project_id='p1'").run();

  const published: StreamMessage['topic'][] = [];
  const live = startLiveSample({ db: s.db, dataDir: s.dir, server: 'http://127.0.0.1:1', now: () => NOW,
    publish: (m) => { published.push(m.topic); }, every: () => () => {}, watch: () => () => {} });
  await live.sync();
  await live.stop(); // before the database closes

  const ledger = await loop(LEDGER);
  assert.deepEqual([ledger.state, ledger.reason.code, ledger.reason.plain], ['stopped', 'loop_stopped_ready', 'Stopped: ready to start.']);
  const shop = await loop(SHOP);
  assert.deepEqual([shop.state, shop.reason.code], ['stopped', 'loop_finished']);
  assert.equal((await loop('p1')).state, 'stopping');
  // Once, although the step ran twice (at the start and by sync).
  assert.equal(published.filter((topic) => topic === 'loops').length, 1);
  assert.equal(all(s.db, "SELECT 1 FROM changes WHERE table_name='loops'").length, 0);
});
