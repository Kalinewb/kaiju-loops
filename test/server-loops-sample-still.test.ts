// A running loop of a sample project that stands still says so: no team works on it. Real projects, the live sample and
// a sample project moved to a real machine never do, and what Start stores stays as it was.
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
const STILL = words('loop_sample_still');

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
    return { json: r.json, change: r.headers.get('x-change-id') };
  };
  const undo = async (change: string | null) => assert.equal((await s.call('POST', `/api/undo/${change}`)).status, 200);
  return { s, loop, press, undo };
}

function saysStill(entry: any) {
  assert.equal(entry.state, 'running');
  assert.deepEqual(entry.reason, { code: 'loop_sample_still', tech: STILL.tech, plain: STILL.plain });
  assert.equal('ramp' in entry, false);
}

test('the words say in both wordings that a sample project stands still', () => {
  assert.equal(STILL.tech, 'running · sample project on a sample machine that takes no work');
  assert.equal(STILL.plain, 'Switched on, but this is a sample project that stands still. No team works on it, so its tasks do not move.');
});

test('Ledger API after Start, and Northwind Shop as filled, say they stand still, with no gradual start', async (t) => {
  const { s, loop, press } = await world(t);
  saysStill(await loop(SHOP));
  saysStill((await press(LEDGER, 'start')).json);
  saysStill(await loop(LEDGER));
  // Also when the sample machine is asleep: nothing goes on when it is back.
  s.db.prepare("UPDATE machines SET state='asleep' WHERE id='sample-machine'").run();
  saysStill(await loop(LEDGER));
});

test('Start still stores the running reason', async (t) => {
  const { s, press } = await world(t);
  await press(LEDGER, 'start');
  assert.equal(one<{ state_reason_code: string }>(s.db, 'SELECT state_reason_code FROM loops WHERE project_id=?', LEDGER).state_reason_code, 'loop_running');
});

test('after Stop, and after Undo of Start, the reason is no longer that it stands still', async (t) => {
  const { loop, press, undo } = await world(t);
  const start = await press(LEDGER, 'start');
  await undo(start.change);
  assert.equal((await loop(LEDGER)).reason.code, 'loop_stopped_ready');
  await press(LEDGER, 'start');
  assert.equal((await press(LEDGER, 'stop')).json.reason.code, 'loop_stopped_owner');
  assert.equal((await loop(LEDGER)).reason.code, 'loop_stopped_owner');
});

test('a real project, the live sample and a moved sample project never say they stand still', async (t) => {
  const { s, loop, press } = await world(t);
  const { machine_id } = joinMachine(s.db);
  const runs = (entry: any) => {
    assert.equal(entry.state, 'running');
    assert.equal(entry.reason.code, 'loop_running');
  };

  seedProject(s.db, machine_id);
  s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id='p1'").run();
  s.db.prepare("UPDATE loops SET state='stopped' WHERE project_id='p1'").run();
  runs((await press('p1', 'start')).json);
  runs(await loop('p1'));

  assert.equal(addLiveSample(s.db, s.dir, NOW), true);
  runs(await loop(LIVE));
  await press(LIVE, 'stop');
  runs((await press(LIVE, 'start')).json);

  s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(machine_id, LEDGER);
  runs((await press(LEDGER, 'start')).json);
  runs(await loop(LEDGER));
});
