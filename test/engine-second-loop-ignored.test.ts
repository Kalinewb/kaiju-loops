// A project can hold more than one loop (docs/PRODUCT.md, "Projects and loops"). Until another loop has work of its own,
// everything that reads "the loop of a project" reads its Build loop, the row whose id is the project's id. Here a second
// loop is put in directly, with other settings and a lower sort, so that a lookup by project alone would meet it first.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { claimWork } from '../server/engine/claim.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const NOW = T0 + 60 * 60_000;
const DAY = T0 - 10 * 60 * 60_000;
const SHA = 'a'.repeat(40);

type State = 'running' | 'stopped' | 'stopping';

/** Every setting differs from the Build loop's: a fast loop whose Finish-by date has come, running all its own limits. */
function addSecondLoop(db: DatabaseSync, state: State, project = 'p1') {
  db.prepare(`INSERT INTO loops (id, project_id, name, job, sort, state, goal, finish_by, week_share, engineers_max, batch_merges,
      batch_age_s, max_attempts, stuck_failures, stuck_hours, started_at, state_reason_code, state_reason_tech, state_reason_plain, state_reason_plain_by)
    VALUES ('second', ?, 'Check', 'check', -1, ?, 'fast', ?, 0, 7, 1, 1, 9, 2, 1, ?, 'loop_stopped_owner', 'other', 'Another loop.', 'template')`)
    .run(project, state, T0 - 1000, T0 - 2000);
}

const secondRow = (db: DatabaseSync) => one<Record<string, unknown>>(db, "SELECT * FROM loops WHERE id='second'");
const buildRow = (db: DatabaseSync) => one<{ state: string; goal: string; engineers_max: number; week_share: number }>(db, "SELECT * FROM loops WHERE id='p1'");

async function world(t: TestContext, o: { second?: State; build?: State; stage?: 'prototype' | 'development' | 'maintained' } = {}) {
  const s = setup({ app: { now: () => NOW } });
  t.after(s.close);
  await s.login();
  const c = clock(NOW);
  const ctx = makeCtx(s.db, c);
  const machine = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=4, test_slots=4').run();
  seedProject(s.db, machine.machine_id, { engineersMax: 2, projectStage: o.stage, files: ['a.ts'] });
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  if (o.build && o.build !== 'running') s.db.prepare("UPDATE loops SET state=? WHERE id='p1'").run(o.build);
  if (o.second) addSecondLoop(s.db, o.second);
  const claim = () => claimWork(ctx, machine.machine_id, { free_engineer_slots: 4, free_test_slots: 4 });
  return { ...s, ctx, machine, claim };
}
type World = Awaited<ReturnType<typeof world>>;

/** A merged task with its commit, so that the main line has something to test and release. */
function merged(db: DatabaseSync, seq: number, sha = SHA) {
  addTask(db, `N-${seq}`, seq, { stage: 'merged' });
  db.prepare('UPDATE tasks SET merged_at=?, merged_sha=? WHERE id=?').run(NOW - 5000, sha, `N-${seq}`);
}

/** A board with a task in several stages, a goal and an idea waiting to be shaped. */
function fill(db: DatabaseSync) {
  db.prepare("INSERT INTO goals (id, project_id, title, rank, state, created_at) VALUES ('g1','p1','Ship it',1,'open',?)").run(T0);
  addTask(db, 'N-2', 2, { files: ['b.ts'] });
  addTask(db, 'N-3', 3, { stage: 'building' });
  merged(db, 4);
  addTask(db, 'N-5', 5, { stage: 'held' });
  addTask(db, 'N-6', 6, { stage: 'triage' });
  db.prepare("UPDATE tasks SET source='idea', source_ref='i1' WHERE id='N-6'").run();
  db.prepare("INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES ('i1','p1','An idea','shaping','[\"N-6\"]',?)").run(T0);
  db.prepare("UPDATE tasks SET goal_id='g1' WHERE id IN ('N-2','N-4')").run();
}

const PAIRS: { build: State; second: State }[] = [
  { build: 'running', second: 'stopped' },
  { build: 'running', second: 'running' },
  { build: 'stopped', second: 'stopped' },
  { build: 'stopping', second: 'stopping' },
];

test('Now and Plan list each task once and answer as without the second loop', async (t) => {
  for (const { build, second } of PAIRS) {
    const [plain, two] = [await world(t, { build }), await world(t, { build, second })];
    fill(plain.db);
    fill(two.db);
    for (const path of [`/api/now?since=${DAY}`, '/api/plan', '/api/queue']) {
      const [want, got] = [await plain.call('GET', path), await two.call('GET', path)];
      assert.equal(got.status, 200, path);
      assert.deepEqual(got.json, want.json, `${path}, Build ${build}, second ${second}`);
    }
    const ids = (await two.call('GET', `/api/now?since=${DAY}`)).json.cards.map((c: { id: string }) => c.id);
    assert.deepEqual(ids, [...new Set(ids)], 'no card twice');
    assert.ok(ids.includes('N-2') && ids.includes('N-4'));
  }
});

test('Loops gives the project once, with the Build loop\'s state, reason and settings', async (t) => {
  for (const { build, second } of [...PAIRS, { build: 'stopped', second: 'running' } as const]) {
    const [plain, two] = [await world(t, { build }), await world(t, { build, second })];
    const [want, got] = [await plain.call('GET', '/api/loops'), await two.call('GET', '/api/loops')];
    assert.equal(got.json.loops.length, 1);
    assert.equal(got.json.loops[0].state, build);
    assert.deepEqual(got.json, want.json);
    assert.deepEqual((await two.call('GET', '/api/loops/p1/settings')).json, (await plain.call('GET', '/api/loops/p1/settings')).json);
  }
});

test('start, stop, their Undo and a settings change alter only the Build loop', async (t) => {
  for (const second of ['stopped', 'running', 'stopping'] as const) {
    const w = await world(t, { second });
    // The second loop holds the same number of engineers as the Build loop, so a change of team would reach it too.
    w.db.prepare("UPDATE loops SET engineers_max=2 WHERE id='second'").run();
    const kept = secondRow(w.db);
    const same = (what: string) => assert.deepEqual(secondRow(w.db), kept, `${what}, second ${second}`);
    const undo = async (r: { headers: Headers }) => {
      const done = await w.call('POST', `/api/undo/${r.headers.get('x-change-id')}`);
      assert.equal(done.status, 200);
    };

    const stop = await w.call('POST', '/api/loops/p1/stop');
    assert.equal(stop.status, 200);
    assert.equal(buildRow(w.db).state, 'stopped');
    same('stop');
    await undo(stop);
    assert.equal(buildRow(w.db).state, 'running');
    same('Undo of a stop');
    await w.call('POST', '/api/loops/p1/stop');
    const start = await w.call('POST', '/api/loops/p1/start');
    assert.equal(start.status, 200);
    assert.equal(buildRow(w.db).state, 'running');
    same('start');
    await undo(start);
    assert.equal(buildRow(w.db).state, 'stopped');
    same('Undo of a start');

    const change = await w.call('PATCH', '/api/loops/p1/settings', { goal: 'week', engineers_max: 3, max_attempts: 5 });
    assert.equal(change.status, 200);
    assert.deepEqual([buildRow(w.db).goal, buildRow(w.db).engineers_max], ['week', 3]);
    same('a settings change');
    await undo(change);
    assert.deepEqual([buildRow(w.db).goal, buildRow(w.db).engineers_max], ['steady', 2]);
    same('Undo of a settings change');

    w.db.prepare("INSERT INTO presets (id, name, people) VALUES ('pair', 'Pair', '[{\"template\":\"engineer\",\"count\":3}]')").run();
    const team = await w.call('PATCH', '/api/loops/p1/settings', { preset_id: 'pair' });
    assert.equal(team.status, 200);
    same('a change of team');
    await undo(team);
    same('Undo of a change of team');
  }
});

test('a stopping Build loop is settled alone when its last started task ends', async (t) => {
  const w = await world(t, { second: 'stopping' });
  addTask(w.db, 'N-2', 2, { stage: 'building' });
  w.db.prepare('INSERT INTO attempts (id, task_id, n, machine_id, started_at) VALUES (?,?,1,?,?)').run('a1', 'N-2', w.machine.machine_id, T0);
  const kept = secondRow(w.db);
  assert.equal((await w.call('POST', '/api/loops/p1/stop')).json.state, 'stopping');
  inTransaction(w.ctx, (ob) => applyEvent(w.ctx, ob, 'N-2', { type: 'owner_stop' }));
  assert.equal(buildRow(w.db).state, 'stopped');
  assert.deepEqual(secondRow(w.db), kept);
});

test('a preset that only the second loop has stays in use and cannot be removed', async (t) => {
  const w = await world(t, { second: 'stopped' });
  w.db.prepare("INSERT INTO presets (id, name, people, builtin) VALUES ('mine', 'Mine', '[]', 0)").run();
  w.db.prepare("UPDATE loops SET preset_id='mine'").run();
  assert.deepEqual((await w.call('GET', '/api/presets')).json.presets[0].usedBy, ['Notch'], 'the project once');
  w.db.prepare("UPDATE loops SET preset_id=NULL WHERE id='p1'").run();
  const r = await w.call('DELETE', '/api/presets/mine');
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'preset_in_use');
});

/** Takes the second loop's Finish-by date away, so it stays running through a claim and only a lookup could stop it. */
const noDate = (db: DatabaseSync) => db.prepare("UPDATE loops SET finish_by=NULL WHERE id='second'").run();

/** Claims until there is nothing left, and returns what was handed out and what it left behind. */
function handedOut(w: World) {
  const jobs: string[] = [];
  for (let i = 0; i < 10; i++) {
    const job = w.claim();
    if (!job) break;
    const row = one<{ kind: string; task_id: string | null }>(w.db, 'SELECT kind, task_id FROM jobs WHERE id=?', job.id);
    jobs.push(`${row.kind} ${row.task_id}`);
  }
  return {
    jobs,
    tasks: all(w.db, 'SELECT id, stage FROM tasks ORDER BY id'),
    waits: all(w.db, 'SELECT task_id, cause_code, cause_plain FROM phases WHERE ended_at IS NULL ORDER BY task_id'),
  };
}

test('claimWork hands out the same work as without the second loop, also when only the second one runs', async (t) => {
  for (const { build, second } of [...PAIRS, { build: 'stopped', second: 'running' } as const]) {
    const [plain, two] = [await world(t, { build }), await world(t, { build, second })];
    for (const w of [plain, two]) {
      addTask(w.db, 'N-2', 2, { files: ['b.ts'] });
      addTask(w.db, 'N-3', 3, { files: ['c.ts'] });
    }
    const kept = secondRow(two.db);
    const want = handedOut(plain);
    assert.equal(want.jobs.filter((j) => j.startsWith('build')).length, build === 'running' ? 2 : 0);
    assert.deepEqual(handedOut(two), want, `Build ${build}, second ${second}`);
    assert.deepEqual(secondRow(two.db), kept, 'the second loop is not finished or changed by the engine');
  }
});

test('an idea of a paused Build loop is shaped as paused work although the second loop runs', async (t) => {
  const w = await world(t, { build: 'stopped', second: 'running' });
  noDate(w.db);
  w.db.prepare("UPDATE tasks SET stage='triage', source='idea', source_ref='i1' WHERE id='N-1'").run();
  w.db.prepare("INSERT INTO ideas (id, project_id, text, state, task_ids, created_at) VALUES ('i1','p1','An idea','shaping','[\"N-1\"]',?)").run(T0);
  const job = w.claim()!;
  assert.equal(one<{ paused: number }>(w.db, "SELECT json_extract(payload,'$.while_paused') AS paused FROM jobs WHERE id=?", job.id).paused, 1);
});

const jobsOf = (db: DatabaseSync, kind: string) => one<{ n: number }>(db, 'SELECT count(*) AS n FROM jobs WHERE kind=?', kind).n;

/** A main line that is due for each of the three: a whole-suite run, a search for what broke it, or a release. */
function due(db: DatabaseSync, kind: 'batch' | 'bisect' | 'deploy') {
  db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-1'").run();
  merged(db, 2);
  if (kind === 'deploy') {
    db.prepare("UPDATE projects SET deploy=? WHERE id='p1'").run(JSON.stringify({ branches: ['deploy'], every: 0 }));
    return;
  }
  db.prepare("UPDATE projects SET check_config=? WHERE id='p1'").run(JSON.stringify({ full: ['npm test'] }));
  if (kind === 'bisect') {
    db.prepare("INSERT INTO batches (id, project_id, sha, from_sha, started_at, ended_at, result, failures) VALUES ('b1','p1',?,'base',?,?,'red','[]')")
      .run(SHA, NOW - 500, NOW - 400);
    db.prepare("UPDATE projects SET red_since=? WHERE id='p1'").run(NOW - 400);
  }
}

test('batch, bisect and deploy jobs are made at most once, and only when the Build loop runs', async (t) => {
  for (const [kind, stage] of [['batch', 'development'], ['bisect', 'maintained'], ['deploy', 'prototype']] as const) {
    for (const build of ['running', 'stopped'] as const) {
      const w = await world(t, { build, second: 'running', stage });
      noDate(w.db);
      due(w.db, kind);
      for (let i = 0; i < 4; i++) w.claim();
      assert.equal(jobsOf(w.db, kind), build === 'running' ? 1 : 0, `${kind}, Build ${build}`);
    }
  }
});

test('the Build loop says when the next whole-suite run is due, not the second loop', async (t) => {
  const w = await world(t, { second: 'running' });
  noDate(w.db);
  due(w.db, 'batch');
  // A green run, then one merge: the second loop would ask for a run after one merge, the Build loop after five.
  w.db.prepare("INSERT INTO batches (id, project_id, sha, started_at, ended_at, result, failures) VALUES ('b0','p1','base',?,?,'green','[]')").run(NOW - 10_000, NOW - 9000);
  w.claim();
  assert.equal(jobsOf(w.db, 'batch'), 0);
});

test('removing a project\'s setup by Undo leaves no loop row behind', async (t) => {
  for (const state of ['stopped', 'running'] as const) {
    const w = await world(t);
    const made = await w.call('POST', '/api/projects', { name: 'Draft work' });
    assert.equal(made.status, 201);
    const id = made.json.id as string;
    addSecondLoop(w.db, state, id);
    const loops = () => all(w.db, 'SELECT * FROM loops WHERE project_id=? ORDER BY id', id);
    const kept = loops();
    const refused = await w.call('POST', `/api/undo/${made.headers.get('x-change-id')}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, 'project_has_loop');
    assert.equal(kept.length, 2);
    assert.deepEqual(loops(), kept);
    assert.ok(one(w.db, 'SELECT 1 FROM projects WHERE id=?', id));
    w.db.prepare("DELETE FROM loops WHERE id='second'").run();
    const undone = await w.call('POST', `/api/undo/${made.headers.get('x-change-id')}`);
    assert.equal(undone.status, 200);
    assert.deepEqual(all(w.db, 'SELECT id FROM loops WHERE project_id=?', id), []);
    assert.equal(one(w.db, 'SELECT 1 FROM projects WHERE id=?', id), undefined);
  }
});
