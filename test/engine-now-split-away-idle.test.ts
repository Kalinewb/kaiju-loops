// Now's idle line when the only open work is a task that waits to be split and its computer is away: it names that computer,
// in the words of the task's own detail, instead of saying that no task is ready. Worked out when read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setPhase } from '../server/engine/apply.ts';
import { finishWork } from '../server/engine/report.ts';
import type { Words } from '../shared/api.ts';
import type { Cause } from '../shared/flow.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };

/** A running loop with a product manager and an engineer. N-1 used up its tries and waits for its split. */
async function world(t: test.TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const ctx = makeCtx(s.db, c, s.dir);
  const { machine_id: machine, token } = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine, { maxAttempts: 3, engineersMax: 5, files: ['one'] });
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES ('pv-a','openai-compat','Acme','http://127.0.0.1:1111/v1','[]',?)").run(T0);
  for (const [id, template] of [['pm1', 'pm'], ['eng-a', 'engineer']] as const) {
    s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, working) VALUES (?,'p1',?,?,'pv-a',1)").run(id, template, id);
  }
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machine, job.id, { result });
  for (let i = 0; i < 3; i++) {
    const build = claim()!;
    assert.equal(build.payload.task.id, 'N-1');
    finish(build, BUILD_OK);
    finish(claim()!, CHECKS_FAILED);
  }
  assert.equal(one<{ cause_code: string }>(s.db, "SELECT cause_code FROM phases WHERE task_id='N-1' AND ended_at IS NULL").cause_code, 'split_waiting');
  await s.login();
  /** The computers stop answering; they last did some 20 minutes ago, on a whole minute. */
  const seen = () => Math.floor(c.now / MIN) * MIN - 20 * MIN;
  const sleep = (state = 'asleep', id: string = machine) => s.db.prepare('UPDATE machines SET state=?, last_seen_at=? WHERE id=?').run(state, seen(), id);
  const heartbeat = async () => {
    const res = await s.withToken(token, 'POST', '/api/runner/heartbeat', { running: [] });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  };
  /** What a computer being away says now. */
  const away = (name = 'Laptop') => words('waiting_machine_away', { machineName: name, since: new Date(seen()).toISOString().slice(11, 16) });
  let seq = 1;
  /** Another task of the first project, in this stage and with this wait, as the engine writes it. */
  const taskIn = (stage: string, cause: Cause | null, project = 'p1') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`] });
    s.db.prepare('UPDATE tasks SET project_id=?, stage=? WHERE id=?').run(project, stage, id);
    if (cause) setPhase(s.db, { id, project_id: project }, { phase: stage === 'held' ? 'held' : 'waiting_start', cause }, c.now);
    return id;
  };
  /** A second project on its own computer, with a loop that runs. */
  const second = () => {
    const other = joinMachine(s.db, 'Desktop').machine_id;
    s.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, created_at, setup_state) VALUES ('p2','M','Mill',?,'development',?,'ready')").run(other, T0);
    s.db.prepare("INSERT INTO loops (project_id, state, max_attempts, engineers_max) VALUES ('p2','running',3,2)").run();
    return other;
  };
  return { s, c, sleep, heartbeat, away, taskIn, second };
}
type World = Awaited<ReturnType<typeof world>>;

async function idle(w: World, project?: string): Promise<Words> {
  const res = await w.s.call('GET', `/api/now?since=0${project ? `&project=${project}` : ''}`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return (res.json as NowAnswer).figures.idle;
}

async function is(w: World, code: 'idle_nothing_ready' | 'idle_no_loop', project?: string) {
  const { tech, plain } = words(code);
  assert.deepEqual(await idle(w, project), { tech, plain });
}

async function names(w: World, name = 'Laptop', project?: string) {
  const { tech, plain } = w.away(name);
  assert.deepEqual(await idle(w, project), { tech, plain });
}

const written = (w: World) => ['tasks', 'phases', 'events', 'jobs', 'machines'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));

test("the idle line is what the task's detail says, until the next heartbeat", async (t) => {
  const w = await world(t);
  await is(w, 'idle_nothing_ready');
  w.sleep();
  const rows = written(w);
  const detail = await w.s.call('GET', '/api/tasks/N-1');
  const line = await idle(w);
  assert.deepEqual(line, (detail.json as TaskDetail).status);
  assert.match(line.plain, /"Laptop".*since \d\d:\d\d\./);
  assert.deepEqual(written(w), rows, 'reading writes nothing');

  await w.heartbeat();
  await is(w, 'idle_nothing_ready');
});

test('with one computer of two away, only its own project names it', async (t) => {
  const w = await world(t);
  w.second();
  w.taskIn('held', { code: 'split_waiting', params: { n: 3 } }, 'p2');
  w.sleep();
  await is(w, 'idle_nothing_ready');
  await is(w, 'idle_nothing_ready', 'p2');
  await names(w, 'Laptop', 'p1');
});

test('with both computers away, the task that has waited longest is named', async (t) => {
  const w = await world(t);
  const other = w.second();
  const id = w.taskIn('held', { code: 'split_waiting', params: { n: 3 } }, 'p2');
  w.sleep();
  w.sleep('asleep', other);
  w.s.db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(T0 - MIN, id);
  await names(w, 'Desktop');
  w.s.db.prepare('UPDATE tasks SET stage_since=? WHERE id=?').run(w.c.now + MIN, id);
  await names(w, 'Laptop');
});

test('a ready task goes before it', async (t) => {
  const w = await world(t);
  w.second();
  w.taskIn('ready', { code: 'waiting_slot', params: {} }, 'p2');
  w.sleep();
  assert.equal((await idle(w)).plain, words('waiting_slot').plain);
});

test('a task the owner keeps, one held by a question and one the owner stopped do not count', async (t) => {
  const w = await world(t);
  const other = w.second();
  const kept = w.taskIn('held', { code: 'split_waiting', params: { n: 3 } }, 'p2');
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(kept);
  w.taskIn('held', { code: 'held', params: { why: 'attempts used up' } }, 'p2');
  w.taskIn('held', { code: 'held_stopped', params: {} }, 'p2');

  // On a computer that answers they do not take the away computer's place.
  w.sleep();
  await names(w);
  await is(w, 'idle_nothing_ready', 'p2');

  // And on an away computer they are not named.
  w.sleep('asleep', other);
  await is(w, 'idle_nothing_ready', 'p2');
});

test('started work that waits for a red main line says so', async (t) => {
  const w = await world(t);
  w.taskIn('merging', { code: 'waiting_red', params: {} });
  w.sleep();
  const { tech, plain } = words('waiting_red');
  assert.deepEqual(await idle(w), { tech, plain });
});

test('with every loop stopped the line says that no loop is running', async (t) => {
  const w = await world(t);
  const r = await w.s.call('POST', '/api/loops/p1/stop');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  w.sleep();
  await is(w, 'idle_no_loop');
});

test("an 'offline' computer changes nothing", async (t) => {
  const w = await world(t);
  w.sleep('offline');
  const rows = written(w);
  await is(w, 'idle_nothing_ready');
  assert.deepEqual(written(w), rows, 'reading writes nothing');
});
