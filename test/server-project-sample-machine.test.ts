// "Runs on" and sample data: a sample machine does only made-up work, so a real project is never offered one and choosing
// it is refused. A sample project may use every machine; a real one already on a sample machine sees it until it moves.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addSampleProjects, readSampleMarker, removeSampleData } from '../server/engine/sample-projects.ts';
import { words } from '../shared/words.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SAMPLE_PROJECT = 'sample-northwind-shop';
const ADDED = 'sample-machine';

async function start(t: TestContext, o: { sample?: boolean } = {}) {
  const s = setup();
  t.after(s.close);
  await s.login();
  const real = joinMachine(s.db, 'My laptop').machine_id;
  const mine = (await s.call('POST', '/api/projects', { name: 'Shop' })).json.id as string;
  let live = '';
  const fill = () => {
    addSampleProjects(s.db, Date.now());
    // The live sample's machine joins like any other and only the marker says what it is.
    live = joinMachine(s.db, 'Live sample machine').machine_id;
    const marker = readSampleMarker(s.db)!;
    s.db.prepare("UPDATE settings SET value=? WHERE key='sample_data'").run(JSON.stringify({ ...marker, machines: [...marker.machines, live] }));
  };
  if (o.sample !== false) fill();
  const list = async () => (await s.call('GET', '/api/projects')).json;
  const one_ = async (id: string) => (await list()).projects.find((p: any) => p.id === id);
  const state = () => JSON.stringify([s.db.prepare('SELECT * FROM projects ORDER BY id').all(), s.db.prepare('SELECT * FROM loops ORDER BY id').all(),
    one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n]);
  return { s, real, mine, fill, live: () => live, list, project: one_, state };
}

const values = (options: { value: string }[]) => options.map((o) => o.value).sort();

function refused(r: { status: number; json: any }) {
  const w = words('project_sample_machine');
  assert.equal(r.status, 400, JSON.stringify(r.json));
  assert.deepEqual([r.json.code, r.json.tech, r.json.error], ['project_sample_machine', w.tech, w.plain]);
}

test('the shared choices hold only real machines, and a real project has no list of its own', async (t) => {
  const w = await start(t);
  const got = await w.list();
  assert.deepEqual(got.choices.machines, [{ value: w.real, label: 'My laptop' }]);
  assert.equal('machines' in await w.project(w.mine), false);
});

test('a sample project has every machine and may move to a sample or a real one', async (t) => {
  const w = await start(t);
  assert.deepEqual(values((await w.project(SAMPLE_PROJECT)).machines), [ADDED, w.live(), w.real].sort());
  for (const machine_id of [w.live(), w.real, ADDED]) {
    const r = await w.s.call('PATCH', `/api/projects/${SAMPLE_PROJECT}`, { machine_id });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.values.machine_id, machine_id);
  }
});

test('a sample machine for a real project is refused, and nothing is made or changed', async (t) => {
  const w = await start(t);
  const before = w.state();
  for (const machine_id of [ADDED, w.live()]) {
    refused(await w.s.call('POST', '/api/projects', { name: 'Other', machine_id }));
    refused(await w.s.call('PATCH', `/api/projects/${w.mine}`, { machine_id }));
    refused(await w.s.call('PATCH', `/api/projects/${w.mine}`, { name: 'Renamed', machine_id }));
  }
  for (const machine_id of ['nope', 'sample-nope']) {
    for (const r of [await w.s.call('POST', '/api/projects', { machine_id }), await w.s.call('PATCH', `/api/projects/${w.mine}`, { machine_id })]) {
      assert.equal(r.status, 400);
      assert.equal(r.json.error, 'Pick one of the choices.');
    }
  }
  assert.equal(w.state(), before);
});

test('a real project already on a sample machine sees it, can be renamed and moved off, and Undo moves it back', async (t) => {
  const w = await start(t);
  for (const [on, other] of [[ADDED, w.live()], [w.live(), ADDED]]) {
    w.s.db.prepare('UPDATE projects SET machine_id=? WHERE id=?').run(on, w.mine);
    assert.deepEqual(values((await w.project(w.mine)).machines), [on, w.real].sort());
    const renamed = await w.s.call('PATCH', `/api/projects/${w.mine}`, { name: `Shop on ${on}` });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    assert.deepEqual(values(renamed.json.machines), [on, w.real].sort());
    refused(await w.s.call('PATCH', `/api/projects/${w.mine}`, { machine_id: other }));
    const moved = await w.s.call('PATCH', `/api/projects/${w.mine}`, { machine_id: w.real });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal('machines' in moved.json, false);
    const undone = await w.s.call('POST', `/api/undo/${moved.headers.get('x-change-id')}`);
    assert.equal(undone.status, 200, JSON.stringify(undone.json));
    assert.equal((await w.project(w.mine)).values.machine_id, on);
  }
});

test('after the sample data is removed the answers are as they were before it was added', async (t) => {
  const w = await start(t, { sample: false });
  const before = await w.list();
  w.fill();
  assert.equal(removeSampleData(w.s.db), true);
  // The live sample's machine goes with the data, as the marker listed it.
  assert.deepEqual(await w.list(), before);
});
