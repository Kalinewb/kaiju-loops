// A usage limit stays with the provider it was hit on: moving the person who hit it, or giving the task to someone on
// another provider, neither moves the limit nor keeps the task waiting for it (docs/ARCHITECTURE.md section 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { providerHolds, RETRY_AFTER_MS } from '../server/engine/hold.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const RESET = T0 + 90 * 60_000;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const LIMIT: JobResult = { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: RESET, tech: 'openai-compat said: limit' } };

/** A running loop with providers pv-a and pv-b, an engineer on each and one more on pv-a; N-1 belongs to eng-a. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machineId, { engineersMax: 5, files: ['one'] });
  for (const [id, port] of [['pv-a', 1111], ['pv-b', 2222]] as const) {
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)').run(id, 'openai-compat', id, `http://127.0.0.1:${port}/v1`, '[]', T0);
  }
  const person = (id: string, template: string, providerId: string) =>
    s.db.prepare('INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?,?,?,?,?)').run(id, 'p1', template, id, providerId);
  person('eng-a', 'engineer', 'pv-a');
  person('eng-b', 'engineer', 'pv-b');
  person('eng-a2', 'engineer', 'pv-a');
  const give = (taskId: string, personId: string) => s.db.prepare("UPDATE tasks SET assignee_person_id=?, assign_mode='manual' WHERE id=?").run(personId, taskId);
  const task = (n: number, personId: string) => { addTask(s.db, `N-${n}`, n, { files: [`f${n}`] }); give(`N-${n}`, personId); };
  give('N-1', 'eng-a');
  const move = (personId: string, providerId: string) => s.db.prepare('UPDATE people SET provider_id=? WHERE id=?').run(providerId, personId);
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** Stores the job's model run, as the machine does, and then ends the job with a limit. */
  const hitLimit = (job: ClaimedJob, role: 'build' | 'review') => {
    assert.equal(storeEvents(ctx, machineId, job.id, [{ id: crypto.randomUUID(), kind: 'model_run', data: {
      role, provider_kind: 'openai-compat', model_id: 'm', effort: 'high', started_at: c.now, ended_at: c.now, cost_usd: null, cost_estimated: false,
      tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'limit',
    } }]), 1);
    finish(job, LIMIT);
  };
  const wait = (taskId: string) => one<{ cause_code: string } | undefined>(s.db, 'SELECT cause_code FROM phases WHERE task_id=? AND ended_at IS NULL', taskId);
  const holds = () => providerHolds(s.db, machineId, c.now).map((h) => [h.provider, h.providerId, h.until]);
  return { s, c, person, give, task, move, claim, finish, hitLimit, wait, holds };
}

const taskOf = (job: ClaimedJob | null) => job?.payload.task.id;

test('a limit hit by a build stays with its provider when the person is moved to another', (t) => {
  const w = world(t);
  w.hitLimit(w.claim()!, 'build');
  w.move('eng-a', 'pv-b');
  assert.deepEqual(w.holds(), [['openai-compat', 'pv-a', RESET]]);
  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  w.task(2, 'eng-a2');
  w.task(3, 'eng-b');
  assert.equal(taskOf(w.claim()), 'N-3');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-2')?.cause_code, 'waiting_limit');
});

test('a limit hit by a review stays with its provider when the Reviewer is moved', (t) => {
  const w = world(t);
  w.person('rev', 'reviewer', 'pv-a');
  w.give('N-1', 'eng-b');
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  const review = w.claim()!;
  assert.equal(review.payload.kind, 'review');
  w.hitLimit(review, 'review');
  w.move('rev', 'pv-b');
  assert.deepEqual(w.holds(), [['openai-compat', 'pv-a', RESET]]);
  // The finished change waits for its review, which goes to the Reviewer's new provider at once.
  const again = w.claim()!;
  assert.deepEqual([again.payload.kind, taskOf(again)], ['review', 'N-1']);
  w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  w.task(2, 'eng-a');
  w.task(3, 'eng-b');
  assert.equal(taskOf(w.claim()), 'N-3');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-2')?.cause_code, 'waiting_limit');
});

test('a task given to someone on another provider after a limit starts at once', (t) => {
  const w = world(t);
  w.hitLimit(w.claim()!, 'build');
  w.give('N-1', 'eng-b');
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('a task given to someone else on the same provider after a limit waits until the reset', (t) => {
  const w = world(t);
  w.hitLimit(w.claim()!, 'build');
  w.give('N-1', 'eng-a2');
  w.c.now = RESET - 1;
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1')?.cause_code, 'waiting_limit');
  w.c.now = RESET;
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('after a review limit the task waits for the Reviewer\'s provider, and starts once the Reviewer is moved off it', (t) => {
  const w = world(t);
  w.person('rev', 'reviewer', 'pv-b');
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  w.hitLimit(w.claim()!, 'review');
  w.c.now = T0 + 1;
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1')?.cause_code, 'waiting_limit');
  w.move('rev', 'pv-a');
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('after a review limit with no Reviewer working, the next engineer\'s provider counts', (t) => {
  const w = world(t);
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  w.hitLimit(w.claim()!, 'review');
  w.give('N-1', 'eng-a2');
  assert.equal(w.claim(), null);
  w.give('N-1', 'eng-b');
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('with no model run and no person, everybody of that kind waits', (t) => {
  const w = world(t);
  const build = w.claim()!;
  w.s.db.prepare('UPDATE attempts SET person_id=NULL').run();
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.person_id', '$.provider_id')").run();
  w.finish(build, LIMIT);
  assert.deepEqual(w.holds(), [['openai-compat', null, RESET]]);
  w.give('N-1', 'eng-b');
  w.task(2, 'eng-a');
  assert.equal(w.claim(), null);
  for (const id of ['N-1', 'N-2']) assert.equal(w.wait(id)?.cause_code, 'waiting_limit', id);
});

test('after a failure of the machine the task rests 5 minutes, whichever provider it is given to', (t) => {
  const w = world(t);
  w.finish(w.claim()!, { outcome: 'env_failed', files_changed: [] });
  w.give('N-1', 'eng-b');
  w.c.now = T0 + RETRY_AFTER_MS - 1;
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1')?.cause_code, 'waiting_retry');
  w.c.now = T0 + RETRY_AFTER_MS;
  assert.equal(taskOf(w.claim()), 'N-1');
});

test('at the reset time everything can start again', (t) => {
  const w = world(t);
  w.hitLimit(w.claim()!, 'build');
  w.move('eng-a', 'pv-b');
  w.task(2, 'eng-a2');
  w.c.now = RESET;
  assert.deepEqual(w.holds(), []);
  assert.deepEqual([taskOf(w.claim()), taskOf(w.claim())].sort(), ['N-1', 'N-2']);
});
