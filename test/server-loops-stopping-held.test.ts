// A stopping loop whose started tasks all wait for the AI plan (a usage limit, or the pace line) says so, on Loops and on
// Now, with the recorded words of the wait. The server is real, the engine is driven directly on a fixed clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

process.env.TZ = 'UTC';

const DAY = 24 * 60 * 60_000;
/** 14:20 on the day the clock starts at 10:00. */
const RESET = T0 + (4 * 60 + 20) * 60_000;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const PASSED: JobResult = { outcome: 'passed' };
const PASS: JobResult = { outcome: 'ok', verdict: { pass: true, blocking: 0, findings: [], summary: '' } };
const LIMIT: JobResult = { outcome: 'limit', limit: { window: 'five_hour', resets_at: RESET, tech: 'the plan limit was reached' } };

const HELD_PLAIN = "Stopping, but what it has started has to wait first. Waiting for the AI plan's usage limit to reset at 14:20.";
const USUAL_PLAIN = 'Stopping: it finishes the tasks it has already started, and starts nothing new.';

async function world(t: { after: (f: () => void) => void }) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, m.machine_id, { engineersMax: 5, files: ['one'] });
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  const claim = () => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, m.machine_id, job.id, { result });
  /** Takes the next task's build and tests, so that its review is queued, and hands the review out. */
  const toReview = () => {
    finish(claim()!, BUILD_OK); finish(claim()!, PASSED);
    const review = claim()!;
    assert.equal(review.payload.kind, 'review');
    return review;
  };
  const loop = async () => (await s.call('GET', '/api/loops')).json.loops.find((l: { project_id: string }) => l.project_id === 'p1');
  const code = async () => (await loop()).reason.code as string;
  const idle = async (project = '') => (await s.call('GET', `/api/now?since=${T0 - DAY}${project && `&project=${project}`}`)).json.figures.idle as { tech: string; plain: string };
  const stop = async () => (await s.call('POST', '/api/loops/p1/stop')).json;
  const told = () => ctx.seen.filter((x) => x.topic === 'loops').length;
  return { ...s, ctx, c, m, claim, finish, toReview, loop, code, idle, stop, told };
}

test('a stopping loop whose only started task waits for the usage limit says so, with the time, on Loops and on Now', async (t) => {
  const w = await world(t);
  w.finish(w.toReview(), LIMIT);
  const stopped = await w.stop();
  assert.equal(stopped.state, 'stopping');
  for (const reason of [stopped.reason, (await w.loop()).reason]) {
    assert.equal(reason.code, 'loop_stopping_held');
    assert.equal(reason.plain, HELD_PLAIN);
    assert.equal(reason.tech, 'stopping · started tasks held: provider limit (five_hour) until 14:20');
  }
  for (const idle of [await w.idle(), await w.idle('p1')]) assert.deepEqual(idle, { tech: stopped.reason.tech, plain: HELD_PLAIN });
  assert.equal(one<{ state_reason_code: string }>(w.db, "SELECT state_reason_code FROM loops WHERE id='p1'").state_reason_code, 'loop_stopping', 'the stored reason stays');
});

test('with a second started task being built the loop is still finishing; when that one has ended it is held', async (t) => {
  const w = await world(t);
  const review = w.toReview();
  addTask(w.db, 'N-2', 2, { files: ['two'] });
  const build = w.claim()!;
  assert.equal(build.payload.kind, 'build');
  w.finish(review, LIMIT);
  assert.equal((await w.stop()).reason.code, 'loop_stopping');
  assert.equal((await w.idle()).plain, USUAL_PLAIN);
  w.finish(build, { outcome: 'error', files_changed: [] });
  assert.equal(await w.code(), 'loop_stopping_held');
  assert.equal((await w.idle()).plain, HELD_PLAIN);
});

test('a review held by the pace line says the pace wait, and open Loops screens hear of it and of the hand-out', async (t) => {
  const w = await world(t);
  w.finish(w.claim()!, BUILD_OK); w.finish(w.claim()!, PASSED);
  w.db.prepare("UPDATE loops SET goal='steady', week_share=50").run();
  w.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('v-pace','claude-code','Plan',?)").run(T0);
  w.db.prepare("INSERT INTO limit_samples (provider_id, \"window\", used_pct, resets_at, at) VALUES ('v-pace','week',30,?,?)").run(T0 + 3.5 * DAY, T0);
  assert.equal((await w.stop()).reason.code, 'loop_stopping', 'the review waits for its turn so far');

  const before = w.told();
  assert.equal(w.claim(), null);
  assert.equal(w.told(), before + 1, 'the wait begins');
  const reason = (await w.loop()).reason;
  const wait = one<{ cause_tech: string; cause_plain: string }>(w.db, "SELECT * FROM phases WHERE task_id='N-1' AND ended_at IS NULL AND cause_code='waiting_pace'");
  assert.equal(reason.code, 'loop_stopping_held');
  assert.equal(reason.plain, `Stopping, but what it has started has to wait first. ${wait.cause_plain}`);
  assert.equal(reason.tech, `stopping · started tasks held: ${wait.cause_tech}`);
  assert.equal((await w.idle()).plain, reason.plain);
  assert.equal(w.claim(), null);
  assert.equal(w.told(), before + 1, 'the same wait is not announced again');

  w.c.now = T0 + 3 * DAY;
  assert.equal(w.claim()?.payload.kind, 'review');
  assert.equal(w.told(), before + 2, 'the hand-out');
  assert.equal(await w.code(), 'loop_stopping');
});

test('a limit and the hand-out after it are announced for a stopping loop, and the loop is stopped once the task is merged', async (t) => {
  const w = await world(t);
  const review = w.toReview();
  await w.stop();
  let before = w.told();
  w.finish(review, LIMIT);
  assert.equal(w.told(), before + 1, 'the limit');
  assert.equal(await w.code(), 'loop_stopping_held');
  before = w.told();
  assert.equal(w.claim(), null);
  assert.equal(w.told(), before, 'nothing new while it waits');

  w.c.now = RESET + 1;
  const again = w.claim()!;
  assert.equal(again.payload.kind, 'review');
  assert.equal(w.told(), before + 1, 'the hand-out');
  assert.equal(await w.code(), 'loop_stopping');
  w.finish(again, PASS);
  w.finish(w.claim()!, { outcome: 'merged', sha: 'cafe1234' });
  assert.equal((await w.loop()).state, 'stopped');
});

test('a running loop announces neither the limit nor the hand-out, and gives its usual reason', async (t) => {
  const w = await world(t);
  const review = w.toReview();
  const before = w.told();
  w.finish(review, LIMIT);
  assert.equal(await w.code(), 'loop_running');
  w.c.now = RESET + 1;
  assert.equal(w.claim()?.payload.kind, 'review');
  assert.equal(w.told(), before);
});

test('a computer that is away comes first', async (t) => {
  const w = await world(t);
  w.finish(w.toReview(), LIMIT);
  await w.stop();
  w.db.prepare("UPDATE machines SET state='asleep'").run();
  assert.equal(await w.code(), 'loop_stopping_away');
  assert.doesNotMatch((await w.idle()).plain, /has to wait first/);
});

test('another project\'s tasks change nothing', async (t) => {
  const w = await world(t);
  w.finish(w.toReview(), LIMIT);
  await w.stop();
  w.db.prepare("INSERT INTO projects (id, key, name, machine_id, stage, setup_state, created_at) VALUES ('p2','O','Other',?,'development','ready',?)").run(w.m.machine_id, T0 + 1);
  w.db.prepare("INSERT INTO loops (project_id, state) VALUES ('p2','stopping')").run();
  w.db.prepare("INSERT INTO tasks (id, project_id, seq, title, body, stage, stage_since, priority, kind, checks, files, created_at, updated_at) VALUES ('O-1','p2',1,'Other task','','building',?,'medium','feature',?,'[]',?,?)").run(T0, JSON.stringify([{ cmd: 'true', expect: 'exit0' }]), T0, T0);
  const loops = (await w.call('GET', '/api/loops')).json.loops;
  assert.deepEqual(loops.map((l: { reason: { code: string } }) => l.reason.code), ['loop_stopping_held', 'loop_stopping']);
  assert.equal((await w.idle('p1')).plain, HELD_PLAIN);
  assert.equal((await w.idle('p2')).plain, USUAL_PLAIN);
  assert.equal((await w.idle()).plain, USUAL_PLAIN, 'not everything started is held');
});

test('without the recorded words the reason is still a whole sentence', () => {
  const w = words('loop_stopping_held');
  assert.equal(w.plain, 'Stopping, but what it has started has to wait first.');
  assert.equal(w.tech, 'stopping · started tasks held');
});
