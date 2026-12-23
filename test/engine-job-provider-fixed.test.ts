// Moving a person to another AI provider, as the owner does when a limit is hit: a review that waits is run as the Reviewer
// is now, and a job that is already running keeps its cost, usage figures and limit on the provider it was handed out for.
// The keys are fake ones and the data folder is a temporary one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { providerHolds } from '../server/engine/hold.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult, ReviewPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const RESET = T0 + 90 * 60_000;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const LIMIT: JobResult = { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: RESET, tech: 'openai-compat said: limit' } };
const KEYS = { 'pv-a': 'sk-test-a-0123456789-not-a-real-key', 'pv-b': 'sk-test-b-0123456789-not-a-real-key', 'pv-c': 'sk-test-c-0123456789-not-a-real-key' };
const AT_A = { base_url: 'http://127.0.0.1:1111/v1', api_key: KEYS['pv-a'] };
const AT_B = { base_url: 'http://127.0.0.1:2222/v1', api_key: KEYS['pv-b'] };

/** A running loop with two OpenAI-compatible providers that each list their own model, and one of another kind, pv-c. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machineId, { engineersMax: 5, files: ['one'] });
  const provider = (id: string, kind: string, baseUrl: string | null, models: object[]) =>
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)').run(id, kind, id, baseUrl, JSON.stringify(models), T0);
  provider('pv-a', 'openai-compat', AT_A.base_url, [{ id: 'model-of-a', tier: 'standard' }]);
  provider('pv-b', 'openai-compat', AT_B.base_url, [{ id: 'model-of-b', tier: 'standard' }]);
  provider('pv-c', 'claude-code', null, []);
  writeFileSync(join(s.dir, 'secrets.json'), JSON.stringify({ providers: Object.fromEntries(Object.entries(KEYS).map(([id, api_key]) => [id, { api_key }])) }), { mode: 0o600 });
  const person = (id: string, template: string, providerId: string) =>
    s.db.prepare('INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?,?,?,?,?)').run(id, 'p1', template, id, providerId);
  const give = (taskId: string, personId: string) => s.db.prepare("UPDATE tasks SET assignee_person_id=?, assign_mode='manual' WHERE id=?").run(personId, taskId);
  const task = (n: number, personId: string) => { addTask(s.db, `N-${n}`, n, { files: [`f${n}`] }); give(`N-${n}`, personId); };
  const move = (personId: string, providerId: string) => s.db.prepare('UPDATE people SET provider_id=? WHERE id=?').run(providerId, personId);
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** Stores the job's model run with a usage figure, as the machine does, and then ends the job with a limit. */
  const hitLimit = (job: ClaimedJob, role: 'build' | 'pm', result: JobResult = LIMIT) => {
    assert.equal(storeEvents(ctx, machineId, job.id, [{ id: crypto.randomUUID(), kind: 'model_run', data: {
      role, provider_kind: 'openai-compat', model_id: 'm', effort: 'high', started_at: c.now, ended_at: c.now, cost_usd: 0.5, cost_estimated: false,
      tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'limit', limits: [{ window: 'five_hour', used_pct: 100, resets_at: RESET }],
    } }]), 1);
    finish(job, result);
  };
  const storedProvider = (job: ClaimedJob) => one<{ id: string | null }>(s.db, "SELECT json_extract(payload, '$.provider_id') AS id FROM jobs WHERE id=?", job.id).id;
  const runs = () => all(s.db, 'SELECT person_id, provider_id, cost_usd FROM model_runs').map((r) => ({ ...r }));
  const samples = () => all(s.db, 'SELECT used_pct, provider_id FROM limit_samples').map((r) => ({ ...r }));
  const holds = () => providerHolds(s.db, machineId, c.now).map((h) => [h.provider, h.providerId, h.until]);
  const wait = (taskId: string) => one<{ cause_code: string } | undefined>(s.db, 'SELECT cause_code FROM phases WHERE task_id=? AND ended_at IS NULL', taskId);
  return { s, c, person, give, task, move, claim, finish, hitLimit, storedProvider, runs, samples, holds, wait };
}

const taskOf = (job: ClaimedJob | null) => job?.payload.task.id;

/** N-1 built by the engineer on pv-a, with its review by the Reviewer on pv-b waiting for the limit N-2's build hit there. */
function waitingReview(t: test.TestContext) {
  const w = world(t);
  w.person('eng-a', 'engineer', 'pv-a');
  w.person('eng-b', 'engineer', 'pv-b');
  w.person('rev', 'reviewer', 'pv-b');
  w.give('N-1', 'eng-a');
  w.task(2, 'eng-b');
  const builds = [w.claim()!, w.claim()!];
  const byId = (id: string) => builds.find((j) => taskOf(j) === id)!;
  w.finish(byId('N-1'), BUILD_OK);
  const checks = w.claim()!;
  w.finish(byId('N-2'), LIMIT);
  w.finish(checks, { outcome: 'passed' });
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1')?.cause_code, 'waiting_limit');
  return w;
}

test('a waiting review goes to the Reviewer\'s new provider at once, with its address, key and model', (t) => {
  const w = waitingReview(t);
  w.move('rev', 'pv-a');
  w.s.db.prepare("UPDATE people SET instructions='Read the tests first.' WHERE id='rev'").run();
  const review = w.claim()!;
  const payload = review.payload as ReviewPayload;
  assert.equal(payload.kind, 'review');
  assert.equal(payload.person_id, 'rev');
  assert.equal(payload.role.model, 'model-of-a');
  assert.match(payload.instructions ?? '', /Read the tests first\./);
  assert.deepEqual(review.connection, AT_A);
  assert.equal(w.storedProvider(review), 'pv-a');
});

test('a waiting review goes to a provider of another kind when the Reviewer is moved there', (t) => {
  const w = waitingReview(t);
  w.move('rev', 'pv-c');
  const review = w.claim()!;
  const { role } = review.payload as ReviewPayload;
  assert.equal(role.provider_kind, 'claude-code');
  assert.equal(role.model, null);
  assert.deepEqual(review.connection, { api_key: KEYS['pv-c'] });
  assert.equal(w.storedProvider(review), 'pv-c');
});

test('a build that runs while its engineer is moved keeps its run, figures and limit on the old provider', (t) => {
  const w = world(t);
  w.person('eng', 'engineer', 'pv-a');
  w.give('N-1', 'eng');
  const build = w.claim()!;
  w.move('eng', 'pv-b');
  w.hitLimit(build, 'build');
  assert.deepEqual(w.runs(), [{ person_id: 'eng', provider_id: 'pv-a', cost_usd: 0.5 }]);
  assert.deepEqual(w.samples(), [{ used_pct: 100, provider_id: 'pv-a' }]);
  assert.deepEqual(w.holds(), [['openai-compat', 'pv-a', RESET]]);
  const next = w.claim()!;
  assert.equal(taskOf(next), 'N-1');
  assert.deepEqual(next.connection, AT_B);
});

test('a triage job that runs while the product manager is moved keeps its run, figures and limit on the old provider', (t) => {
  const w = world(t);
  w.person('boss', 'product-manager', 'pv-a');
  w.person('eng', 'engineer', 'pv-b');
  w.s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run();
  const triage = w.claim()!;
  assert.equal((triage.payload as { role_name?: string }).role_name, 'pm');
  w.move('boss', 'pv-b');
  w.hitLimit(triage, 'pm', { outcome: 'limit', limit: { window: 'five_hour', resets_at: RESET, tech: 'openai-compat said: limit' } });
  assert.deepEqual(w.runs(), [{ person_id: 'boss', provider_id: 'pv-a', cost_usd: 0.5 }]);
  assert.deepEqual(w.samples(), [{ used_pct: 100, provider_id: 'pv-a' }]);
  assert.deepEqual(w.holds(), [['openai-compat', 'pv-a', RESET]]);
  w.task(2, 'eng');
  assert.equal(taskOf(w.claim()), 'N-1');
  assert.equal(taskOf(w.claim()), 'N-2');
});

test('a review queued before reviews named a person is handed out as it was queued', (t) => {
  const w = world(t);
  w.person('eng', 'engineer', 'pv-a');
  w.person('rev', 'reviewer', 'pv-b');
  w.give('N-1', 'eng');
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.person_id') WHERE kind='review'").run();
  const queued = JSON.parse(one<{ payload: string }>(w.s.db, "SELECT payload FROM jobs WHERE kind='review'").payload) as ReviewPayload;
  const review = w.claim()!;
  assert.deepEqual(review.payload, queued);
  // As before: the address of the task's own person.
  assert.deepEqual(review.connection, AT_A);
});

test('no stored job holds a key or an address', (t) => {
  const w = waitingReview(t);
  w.move('rev', 'pv-a');
  assert.equal(w.claim()!.payload.kind, 'review');
  const jobs = JSON.stringify(all(w.s.db, 'SELECT * FROM jobs'));
  for (const secret of [...Object.values(KEYS), AT_A.base_url, AT_B.base_url]) assert.equal(jobs.includes(secret), false, secret);
});
