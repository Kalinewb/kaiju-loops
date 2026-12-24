// Taking back "Add a project" and then taking that back again (writeProject in server/routes/projects.ts): the project's
// areas and its Build loop come back as they were, and a finish that was taken back first gives its people again.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { finishWork } from '../server/engine/report.ts';
import { knownPeople } from '../server/engine/team.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const FIRST = ['server/auth.ts', 'deploy/keys/**'];
const SECOND = [...FIRST, 'server/pay.ts'];
const NAMES = ['login and tokens', 'database changes', 'deploy scripts', 'found in the code'];

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = s.app.engine;
  const machine = joinMachine(s.db);
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine.machine_id);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine.machine_id);
  const changeOf = (r: Reply): string => {
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    const id = r.headers.get('x-change-id');
    assert.ok(id, JSON.stringify(r.json));
    return id;
  };
  const undo = (change: string) => s.call('POST', `/api/undo/${change}`);
  /** Takes a change back, which must work, and names the line that would bring it back. */
  const takeBack = async (change: string) => {
    const r = await undo(change);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const project = async (repo: string) => {
    const made = await s.call('POST', '/api/projects', { name: repo, repo_url: `https://example.com/me/${repo}.git` });
    assert.equal(made.status, 201);
    const id = made.json.id as string;
    const read = async (sensitive_areas: string[]) => {
      assert.equal((await s.call('POST', `/api/projects/${id}/read`)).status, 200);
      const job = claimWork(ctx, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
      finishWork(ctx, machine.machine_id, job.id, { result: { outcome: 'ok', answer: {
        tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'This week.',
        checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas,
      } } });
    };
    const use = async () => changeOf(await s.call('POST', `/api/projects/${id}/read/areas`));
    const finish = async () => changeOf(await s.call('POST', `/api/projects/${id}/finish`));
    const rows = (table: string) => all(s.db, `SELECT * FROM ${table} WHERE project_id=? ORDER BY sort, rowid`, id);
    const areas = () => rows('sensitive_areas') as { id: string; name: string; globs: string }[];
    const people = () => rows('people') as { template: string; name: string; count: number }[];
    const buildLoop = () => all(s.db, 'SELECT * FROM loops WHERE id=?', id)[0] as Record<string, unknown> | undefined;
    const counts = () => ['people', 'sensitive_areas', 'assign_rules', 'loops'].map((table) => rows(table).length);
    const state = () => all<{ setup_state: string }>(s.db, 'SELECT setup_state FROM projects WHERE id=?', id)[0]?.setup_state;
    const settings = async (change: object) => changeOf(await s.call('PATCH', `/api/loops/${id}/settings`, change));
    return { id, made: made.headers.get('x-change-id')!, read, use, finish, rows, areas, people, buildLoop, counts, state, settings };
  };
  const log = () => JSON.stringify(all(s.db, 'SELECT * FROM changes ORDER BY rowid'));
  return { s, ctx, project, undo, takeBack, changeOf, log, ...await project('recipes') };
}
type World = Awaited<ReturnType<typeof world>>;

/** One press of "Use these areas", or two with a longer second reading. */
async function press(w: World, presses: 1 | 2) {
  await w.read(FIRST);
  await w.use();
  if (presses === 1) return;
  await w.read(SECOND);
  await w.use();
}

/** Takes the new project back and then takes that back. Returns the line that would remove it once more. */
const removeAndReturn = async (w: World) => w.takeBack(await w.takeBack(w.made));

for (const presses of [1, 2] as const) {
  test(`after ${presses} presses of "Use these areas", all four areas come back as they were`, async (t) => {
    const w = await world(t);
    await press(w, presses);
    const areas = w.areas(), loop = w.buildLoop();
    assert.deepEqual(areas.map((a) => a.name), NAMES);
    assert.deepEqual(JSON.parse(areas[3]!.globs), presses === 1 ? FIRST : SECOND);
    const removed = await w.takeBack(w.made);
    assert.deepEqual(w.areas(), []);
    await w.takeBack(removed);
    assert.deepEqual(w.areas(), areas);
    assert.deepEqual(w.buildLoop(), loop);
  });

  test(`after ${presses} presses, the returned project can be taken back once more and no area is left`, async (t) => {
    const w = await world(t);
    await press(w, presses);
    const again = await removeAndReturn(w);
    const returned = await w.takeBack(again);
    assert.deepEqual(all(w.s.db, 'SELECT * FROM sensitive_areas'), []);
    await w.takeBack(returned);
    assert.deepEqual(w.areas().map((a) => a.name), NAMES);
  });
}

test('after a person changed a returned area, taking the project back is refused', async (t) => {
  const w = await world(t);
  await press(w, 2);
  const again = await removeAndReturn(w);
  w.changeOf(await w.s.call('PATCH', `/api/areas/${w.areas()[3]!.id}`, { globs: [...SECOND, 'mine/**'] }));
  const before = w.log();
  const r = await w.undo(again);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'project_has_work');
  assert.equal(w.log(), before);
});

test("a team and a goal chosen during the setup come back, and Finish gives that team's people", async (t) => {
  const w = await world(t);
  await w.settings({ preset_id: 'stabilise', goal: 'fast' });
  const loop = w.buildLoop();
  await removeAndReturn(w);
  assert.deepEqual(w.buildLoop(), loop);
  assert.equal(loop?.preset_id, 'stabilise');
  assert.equal(loop?.goal, 'fast');
  await w.finish();
  const stored = all<{ people: string }>(w.s.db, "SELECT people FROM presets WHERE id='stabilise'")[0]!.people;
  assert.deepEqual(w.people().filter((p) => p.name !== 'Maintainer').map((p) => [p.template, p.count]), knownPeople(stored).map((p) => [p.template, p.count]));
});

test('a chosen team that was removed meanwhile leaves the returned loop without one', async (t) => {
  const w = await world(t);
  const other = await w.project('garden');
  await other.finish();
  const saved = await w.s.call('POST', `/api/projects/${other.id}/presets`, { name: 'Mine' });
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const preset = saved.json.id as string;
  await w.settings({ preset_id: preset });
  const loop = w.buildLoop();
  assert.equal(loop?.preset_id, preset);
  const removed = await w.takeBack(w.made);
  w.changeOf(await w.s.call('DELETE', `/api/presets/${preset}`));
  await w.takeBack(removed);
  assert.deepEqual({ ...w.buildLoop() }, { ...loop, preset_id: null });
});

test('a project removed without a kept copy is made again with a bare loop, and finishing it again gives everything', async (t) => {
  const w = await world(t);
  const finished = await w.finish();
  const counts = w.counts();
  const unfinished = await w.takeBack(finished);
  const removed = await w.takeBack(w.made);
  w.s.db.prepare("DELETE FROM changes WHERE table_name='project_start'").run(); // as removed before the copy was kept
  await w.takeBack(removed);
  assert.deepEqual(w.areas(), []);
  assert.equal(w.buildLoop()?.preset_id, null);
  await w.takeBack(unfinished);
  assert.deepEqual(w.counts(), counts);
});

for (const preset of [null, 'stabilise']) {
  test(`Finish taken back, then the start, then both again: the ${preset ?? 'usual'} team is all there`, async (t) => {
    const w = await world(t);
    if (preset) await w.settings({ preset_id: preset });
    await press(w, 1);
    const finished = await w.finish();
    const counts = w.counts(), areas = w.areas();
    assert.ok(counts.every((n) => n > 0), String(counts));
    const unfinished = await w.takeBack(finished);
    const removeAgain = await removeAndReturn(w);
    assert.equal(w.state(), 'setting_up');
    assert.deepEqual(w.people(), []);
    const again = await w.takeBack(unfinished);
    assert.equal(w.state(), 'ready');
    assert.deepEqual(w.counts(), counts);
    assert.deepEqual(w.areas(), areas);
    // And once more, all the way down and up.
    const down = await w.takeBack(again);
    const removed = await w.takeBack(removeAgain);
    await w.takeBack(removed);
    await w.takeBack(down);
    assert.deepEqual(w.counts(), counts);
  });
}

test('Undo of Finish and Undo of that adds nobody and no area', async (t) => {
  const w = await world(t);
  const finished = await w.finish();
  const tables = () => ['people', 'sensitive_areas', 'assign_rules', 'loops'].map((table) => w.rows(table));
  const before = tables();
  await w.takeBack(await w.takeBack(finished));
  assert.deepEqual(tables(), before);
});

test('a refused Undo of the start leaves the undo log as it was', async (t) => {
  const w = await world(t);
  await press(w, 1);
  // A job that is not part of the setup stops the removal at the very end, after the copy was written.
  createJob(w.s.db, { kind: 'batch', projectId: w.id, machineId: null }, 0);
  const log = w.log(), areas = w.areas(), loop = w.buildLoop();
  const r = await w.undo(w.made);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'project_has_work');
  assert.equal(w.log(), log);
  assert.deepEqual(w.areas(), areas);
  assert.deepEqual(w.buildLoop(), loop);
});

test("another project's areas and people never change", async (t) => {
  const w = await world(t);
  const other = await w.project('garden');
  await other.read(['garden/key.ts']);
  await other.use();
  await other.finish();
  const tables = () => ['people', 'sensitive_areas', 'assign_rules', 'loops'].map((table) => other.rows(table));
  const theirs = tables();
  await press(w, 2);
  const unfinished = await w.takeBack(await w.finish());
  await removeAndReturn(w);
  await w.takeBack(unfinished);
  assert.deepEqual(tables(), theirs);
});

test('the kept copy cannot be taken back by itself', async (t) => {
  const w = await world(t);
  await w.takeBack(w.made);
  const kept = all<{ id: string; actor: string; via: string; row_id: string }>(w.s.db, "SELECT * FROM changes WHERE table_name='project_start'");
  assert.deepEqual(kept.map((c) => [c.actor, c.via, c.row_id]), [['system', 'engine', w.id]]);
  const r = await w.undo(kept[0]!.id);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'undo_unknown_table');
});
