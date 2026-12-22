// Which machine a round of the start talk goes to (server/engine/start-job.ts): never a sample one, the live sample's
// included, and the first real one that has an AI provider which can answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { Outbox } from '../server/engine/context.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { addLiveSample } from '../server/engine/sample-live.ts';
import { addSampleProjects, readSampleMarker } from '../server/engine/sample-projects.ts';
import { removeSampleData } from '../server/engine/sample.ts';
import { makeStartJob } from '../server/engine/start-job.ts';
import { setup } from './helpers/server.ts';
import { T0, all, clock, joinMachine, makeCtx, one } from './helpers/engine.ts';

const MODELS = [{ id: 'm-small', tier: 'small' }];

/** Sample data with its live machine, which joined before any machine of the owner, and a project being set up (`new`). */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  addSampleProjects(s.db, T0);
  assert.equal(addLiveSample(s.db, s.dir, T0), true);
  const live = readSampleMarker(s.db)!.machines.find((id) => !id.startsWith('sample-'))!;
  assert.ok(live, 'the live sample machine has an ordinary id');
  s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(live);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('new','RB','Recipe box',?)").run(T0);
  s.db.prepare("INSERT INTO loops (project_id) VALUES ('new')").run();
  const machine = (name: string) => {
    const id = joinMachine(s.db, name).machine_id;
    s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3 WHERE id=?").run(id);
    return id;
  };
  const api = (id: string) => {
    s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,'openai-compat',?,?,?,?)")
      .run(id, id, `http://127.0.0.1:1111/${id}`, JSON.stringify(MODELS), T0);
    saveProviderKey(s.dir, id, 'not-a-real-key');
  };
  /** A command-line provider that this machine reported as working. */
  const cli = (id: string, on: string) => {
    s.db.prepare("INSERT OR IGNORE INTO providers (id, kind, name, created_at) VALUES (?,'claude-code',?,?)").run(id, id, T0);
    s.db.prepare('INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,?,1)').run(on, id);
  };
  const own = (id: string) => s.db.prepare("UPDATE projects SET machine_id=? WHERE id='new'").run(id);
  const talk = () => makeStartJob(ctx, new Outbox(), 'new', { idea: 'A place for my recipes', answered: [] });
  const startJobs = () => all<{ machine_id: string }>(s.db, "SELECT machine_id FROM jobs WHERE project_id='new'").map((j) => j.machine_id);
  /** Asks one round and gives the machine it was queued for. */
  const goesTo = () => {
    const made = talk();
    assert.equal(made.ok, true);
    return one<{ machine_id: string }>(s.db, 'SELECT machine_id FROM jobs WHERE id=?', made.ok && made.jobId).machine_id;
  };
  return { s, ctx, live, machine, api, cli, own, talk, startJobs, goesTo };
}

test('with an API provider the talk goes to the owner\'s machine, not the live sample that joined first', (t) => {
  const w = world(t);
  const mine = w.machine('Laptop');
  w.api('pv-api');
  assert.equal(w.goesTo(), mine);
  assert.equal(claimWork(w.ctx, w.live, { free_engineer_slots: 1, free_test_slots: 1 }), null);
});

test('a command-line provider that only the owner\'s machine reported is found', (t) => {
  const w = world(t);
  const mine = w.machine('Laptop');
  w.cli('pv-cli', mine);
  assert.equal(w.goesTo(), mine);
});

test('with only sample machines ready there is no machine, also when the project is on the live sample', (t) => {
  for (const onLive of [false, true]) {
    const w = world(t);
    w.api('pv-api');
    w.cli('pv-cli', w.live);
    if (onLive) w.own(w.live);
    assert.deepEqual(w.talk(), { ok: false, missing: 'machine' });
    assert.deepEqual(w.startJobs(), []);
  }
});

test('the talk goes to the first machine that has a working provider, the project\'s own when it has one', (t) => {
  for (const owned of [undefined, 0, 1]) {
    const w = world(t);
    const machines = [w.machine('Laptop'), w.machine('Desktop')];
    if (owned !== undefined) w.own(machines[owned]);
    w.cli('pv-cli', machines[1]);
    assert.equal(w.goesTo(), machines[1], `own machine: ${owned}`);
  }
  const w = world(t);
  const first = w.machine('Laptop');
  w.own(w.machine('Desktop'));
  w.cli('pv-cli', first);
  assert.equal(w.goesTo(), first, 'the project\'s own machine has no provider');
});

test('real machines without a working provider are a missing provider, whatever the live sample has', (t) => {
  const w = world(t);
  w.machine('Laptop');
  w.cli('pv-cli', w.live);
  assert.deepEqual(w.talk(), { ok: false, missing: 'provider' });
  assert.deepEqual(w.startJobs(), []);
});

test('after the sample data is removed the choice is as before', (t) => {
  const w = world(t);
  const first = w.machine('Laptop');
  const second = w.machine('Desktop');
  w.api('pv-api');
  removeSampleData(w.s.db);
  assert.equal(readSampleMarker(w.s.db), null);
  assert.equal(w.goesTo(), first);
  w.own(second);
  assert.equal(w.goesTo(), second);
});
