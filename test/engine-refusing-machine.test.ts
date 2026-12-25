// A machine that says it cannot keep the AI inside the project folder is handed no build and no tests, and the tasks say
// why. The hello and the claims are the engine's own, on a test database with a fixed clock.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { hello, sandboxKey } from '../server/engine/machines.ts';
import { testQueue } from '../server/engine/queue.ts';
import { finishWork } from '../server/engine/report.ts';
import { parseHello } from '../shared/runner-api.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { WAIT_CODES, words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const PLAIN = 'Waiting: Laptop cannot keep the AI inside the project folder, so nothing is built or tested there. Ask whoever looks after that computer to set that up. The work then starts by itself.';
const TECH = "machine Laptop reported sandbox state 'refuses', so no build or checks job is handed to it: no sandbox (bwrap is missing)";
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } };

interface Wait { id: string; phase: string; cause_code: string; cause_tech: string; cause_plain: string }

/** A running loop with one ready task, N-1. The machine has not said anything about its sandbox. */
async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5, test_slots=2').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  s.db.exec("UPDATE projects SET setup_state='ready'");
  /** A hello with this sandbox state, or without a report at all. */
  const say = (state?: 'on' | 'refuses' | 'open') => {
    const req = parseHello({ version: '1', os: 'linux', cores: 1, mem_mb: 1, providers: [], in_flight: [], ...(state && { sandbox: { state, tech: 'no sandbox (bwrap is missing)' } }) });
    assert.ok(req.ok);
    hello(s.db, m.machine_id, req.value, c.now, 120_000);
  };
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  const wait = (id = 'N-1') => one<Wait>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const phases = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM phases').n;
  const stage = (id = 'N-1') => one<{ stage: string }>(s.db, 'SELECT stage FROM tasks WHERE id=?', id).stage;
  const card = async (id = 'N-1') => ((await s.call('GET', '/api/now?since=0')).json.cards as { id: string; status: { tech: string; plain: string }; line?: string }[]).find((x) => x.id === id)!;
  return { s, c, ctx, m, say, claim, finish, wait, phases, stage, card };
}
type World = Awaited<ReturnType<typeof world>>;

const kindOf = (job: ClaimedJob | null) => job?.payload.kind;
const taskOf = (job: ClaimedJob | null) => job?.payload.task.id;

function saysWhy(w: World, id: string, phase: string) {
  const p = w.wait(id);
  assert.deepEqual([p.phase, p.cause_code, p.cause_tech, p.cause_plain], [phase, 'waiting_sandbox', TECH, PLAIN]);
}

/** N-1 with its build done, so its test run is queued, and N-2 still being built. */
function builtOne(w: World) {
  addTask(w.s.db, 'N-2', 2, { files: ['two'] });
  w.say('on');
  const builds = [w.claim()!, w.claim()!];
  assert.deepEqual(builds.map(kindOf), ['build', 'build']);
  const first = builds.find((j) => taskOf(j) === 'N-1')!, second = builds.find((j) => taskOf(j) === 'N-2')!;
  w.c.tick();
  w.finish(first, BUILD_OK);
  return second;
}

const queuedTests = (w: World) => one<{ state: string }>(w.s.db, "SELECT state FROM jobs WHERE task_id='N-1' AND kind='checks'").state;

test('the wait has a code and both wordings, with and without the computer\'s name', () => {
  assert.ok((WAIT_CODES as readonly string[]).includes('waiting_sandbox'));
  const named = words('waiting_sandbox', { machine: 'Laptop', machineName: 'Laptop', why: 'no sandbox (bwrap is missing)' });
  assert.deepEqual([named.tech, named.plain], [TECH, PLAIN]);
  const nameless = words('waiting_sandbox');
  assert.match(nameless.plain, /^Waiting: the computer this project runs on cannot keep the AI inside the project folder/);
  assert.match(nameless.tech, /reported sandbox state 'refuses', so no build or checks job is handed to it$/);
});

test('a ready task of a refusing machine gets no attempt and no job, says why, and is not written again', async (t) => {
  const w = await world(t);
  w.say('refuses');
  assert.equal(w.claim(), null);
  saysWhy(w, 'N-1', 'waiting_start');
  assert.equal(w.stage(), 'ready');
  assert.deepEqual(all(w.s.db, 'SELECT * FROM attempts'), []);
  assert.deepEqual(all(w.s.db, 'SELECT * FROM jobs'), []);
  const written = w.phases();
  for (let i = 0; i < 20; i++) { w.c.tick(60_000); assert.equal(w.claim(), null); }
  assert.equal(w.phases(), written);
});

test('a queued test run is not handed out, its task says why, and another task\'s change in the queue does not overwrite it', async (t) => {
  const w = await world(t);
  const second = builtOne(w);
  w.say('refuses');
  assert.equal(w.claim(), null);
  saysWhy(w, 'N-1', 'waiting_tests');
  assert.equal(queuedTests(w), 'queued');
  assert.deepEqual(testQueue(w.s.db, w.m.machine_id, w.c.now), []);
  const before = w.wait().id;
  w.c.tick();
  w.finish(second, BUILD_OK); // queues another test run, which rewords the waits of the queue
  assert.equal(w.wait().id, before);
  saysWhy(w, 'N-1', 'waiting_tests');
  assert.equal(w.claim(), null);
  saysWhy(w, 'N-2', 'waiting_tests');
  const written = w.phases();
  for (let i = 0; i < 20; i++) { w.c.tick(60_000); assert.equal(w.claim(), null); }
  assert.equal(w.phases(), written);
});

test('a test run that rested after a failure says the computer cannot do it, not a time', async (t) => {
  const w = await world(t);
  builtOne(w);
  w.finish(w.claim()!, { outcome: 'could_not_run', detail: 'no disk' });
  w.say('refuses');
  assert.equal(w.claim(), null);
  saysWhy(w, 'N-1', 'waiting_tests');
});

test('while tests are held, the full test run of the main line is still handed out', async (t) => {
  const w = await world(t);
  builtOne(w);
  w.s.db.prepare("UPDATE projects SET check_config=?").run(JSON.stringify({ full: [{ cmd: 'true', expect: 'exit0' }] }));
  addTask(w.s.db, 'N-9', 9, { stage: 'merged', files: ['nine'] });
  w.s.db.prepare("UPDATE tasks SET merged_sha='abc1234', merged_at=? WHERE id='N-9'").run(T0);
  w.say('refuses');
  assert.equal(kindOf(w.claim()), 'batch');
  assert.equal(queuedTests(w), 'queued');
});

for (const state of ['on', 'open'] as const) {
  test(`after a hello with '${state}' the queued test run and the ready task are handed out, and nothing shows the old wait`, async (t) => {
    const w = await world(t);
    builtOne(w);
    addTask(w.s.db, 'N-3', 3, { files: ['three'] });
    w.say('refuses');
    assert.equal(w.claim(), null);
    saysWhy(w, 'N-1', 'waiting_tests');
    saysWhy(w, 'N-3', 'waiting_start');
    w.say(state);
    w.c.tick();
    const tests = w.claim();
    assert.deepEqual([kindOf(tests), taskOf(tests)], ['checks', 'N-1']);
    const build = w.claim();
    assert.deepEqual([kindOf(build), taskOf(build)], ['build', 'N-3']);
    assert.deepEqual(all(w.s.db, "SELECT * FROM phases WHERE ended_at IS NULL AND cause_code='waiting_sandbox'"), []);
  });
}

test('with no test slot free, a repaired machine\'s tasks wait in line again', async (t) => {
  const w = await world(t);
  builtOne(w);
  w.say('refuses');
  assert.equal(w.claim(), null);
  w.say('on');
  claimWork(w.ctx, w.m.machine_id, { free_engineer_slots: 0, free_test_slots: 0 });
  assert.deepEqual([w.wait().phase, w.wait().cause_code, w.wait().cause_plain], ['waiting_tests', 'waiting_tests', words('waiting_tests').plain]);
});

test('a task that does not get a turn at once after the repair waits for its turn', async (t) => {
  const w = await world(t);
  addTask(w.s.db, 'N-2', 2, { files: ['two'] });
  w.say('refuses');
  assert.equal(w.claim(), null);
  w.say('on');
  assert.equal(taskOf(w.claim()), 'N-1');
  assert.equal(w.wait('N-2').cause_code, 'waiting_start');
});

for (const [name, stored] of [['no report', undefined], ['a value that is not JSON', 'not json'], ['a report with an unknown state', '{"state":"closed","tech":"x"}']] as const) {
  test(`${name} hands out builds and tests as before`, async (t) => {
    const w = await world(t);
    if (stored === undefined) w.say();
    else w.s.db.prepare('INSERT INTO settings (key, value) VALUES (?,?)').run(sandboxKey(w.m.machine_id), stored);
    const build = w.claim()!;
    assert.equal(kindOf(build), 'build');
    w.finish(build, BUILD_OK);
    assert.equal(kindOf(w.claim()), 'checks');
  });
}

test('a queued review and a queued merge are still handed out by a refusing machine', async (t) => {
  const w = await world(t);
  w.say('on');
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  w.say('refuses');
  const review = w.claim()!;
  assert.equal(kindOf(review), 'review');
  w.finish(review, PASS);
  assert.equal(kindOf(w.claim()), 'merge');
});

test('the wait comes before the red main line', async (t) => {
  const w = await world(t);
  w.s.db.prepare('UPDATE projects SET red_since=?').run(T0);
  w.say('on');
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'waiting_red');
  w.say('refuses');
  assert.equal(w.claim(), null);
  saysWhy(w, 'N-1', 'waiting_start');
  w.say('on');
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'waiting_red');
});

test('the wait comes before a usage limit', async (t) => {
  const w = await world(t);
  w.say('on');
  w.finish(w.claim()!, { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', tech: 'limit', resets_at: T0 + 90 * 60_000 } });
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'waiting_limit');
  w.say('refuses');
  assert.equal(w.claim(), null);
  saysWhy(w, 'N-1', 'waiting_start');
});

test('a feature that waits for the Build loop keeps its own words, and a fix says why', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE loops SET state='stopped'").run();
  w.s.db.prepare("INSERT INTO loops (id, project_id, name, job, sort, state, engineers_max) VALUES ('m','p1','Look after','maintain',1,'running',2)").run();
  addTask(w.s.db, 'N-2', 2, { files: ['two'], kind: 'fix' });
  w.say('refuses');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1').cause_code, 'waiting_build_loop');
  saysWhy(w, 'N-2', 'waiting_start');
});

test('the card on Now shows these words, for a ready task and for one that waits for its tests', async (t) => {
  const w = await world(t);
  builtOne(w);
  addTask(w.s.db, 'N-3', 3, { files: ['three'] });
  w.say('refuses');
  assert.equal(w.claim(), null);
  for (const id of ['N-1', 'N-3']) {
    const card = await w.card(id);
    assert.ok(card.status.plain.startsWith(PLAIN), card.status.plain);
    assert.ok(card.status.tech.startsWith(TECH), card.status.tech);
    assert.equal(card.line, 'waiting');
  }
});
