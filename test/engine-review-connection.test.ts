// A review is run as the project's Reviewer, so it gets the Reviewer's provider address and key, and its cost and usage
// figures are kept under the Reviewer and that provider. The keys are fake ones and the data folder is a temporary one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ClaimedJob, ReviewPayload } from '../shared/runner-api.ts';
import { T0, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const ENGINEER_KEY = 'sk-test-engineer-0123456789-not-a-real-key';
const REVIEWER_KEY = 'sk-test-reviewer-0123456789-not-a-real-key';
const ENGINEER_AT = { base_url: 'http://127.0.0.1:1111/v1', api_key: ENGINEER_KEY };
const REVIEWER_AT = { base_url: 'http://127.0.0.1:2222/v1', api_key: REVIEWER_KEY };

interface Options { engineerKind?: 'openai-compat' | 'claude-code'; reviewer?: boolean }

/** A project whose one task is given to an engineer, with (unless told not to) a working Reviewer on a provider of their own. */
function world(t: test.TestContext, o: Options = {}) {
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock(), s.dir);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId, { checks: [{ cmd: 'true', expect: 'exit0' }] });
  const provider = (id: string, kind: string, baseUrl: string | null, createdAt: number) =>
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)').run(id, kind, id, baseUrl, '[]', createdAt);
  const person = (id: string, template: string, providerId: string | null) =>
    s.db.prepare('INSERT INTO people (id, project_id, template, name, provider_id) VALUES (?,?,?,?,?)').run(id, 'p1', template, id, providerId);
  const kind = o.engineerKind ?? 'openai-compat';
  provider('pv-eng', kind, kind === 'claude-code' ? null : ENGINEER_AT.base_url, T0);
  provider('pv-rev', 'openai-compat', REVIEWER_AT.base_url, T0 + 1);
  person('eng', 'engineer', 'pv-eng');
  if (o.reviewer !== false) person('rev', 'reviewer', 'pv-rev');
  s.db.prepare("UPDATE tasks SET assignee_person_id='eng'").run();
  const engineerKeys = kind === 'claude-code' ? {} : { 'pv-eng': { api_key: ENGINEER_KEY } };
  writeFileSync(join(s.dir, 'secrets.json'), JSON.stringify({ providers: { ...engineerKeys, 'pv-rev': { api_key: REVIEWER_KEY } } }), { mode: 0o600 });
  const claim = () => claimWork(ctx, machineId, SLOTS)!;
  const finish = (job: ClaimedJob, result: object) => finishWork(ctx, machineId, job.id, { result: result as never });
  /** Takes the task through its build and its tests, so that its review is next. */
  const toReview = () => {
    const build = claim();
    finish(build, { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: ['built.txt'] });
    finish(claim(), { outcome: 'passed' });
    return build;
  };
  const store = (job: ClaimedJob, events: unknown[]) => storeEvents(ctx, machineId, job.id, events);
  return { s, claim, toReview, store, provider, person };
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const modelRun = (n: number, role: 'build' | 'review') => ({ id: id(n), kind: 'model_run', data: {
  role, provider_kind: 'openai-compat', model_id: 'm', effort: 'medium', started_at: 1000, ended_at: 2000, cost_usd: 0.5, cost_estimated: false,
  tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok', limits: [{ window: 'week', used_pct: n }],
} });
const runs = (w: ReturnType<typeof world>) => all(w.s.db, 'SELECT role, person_id, provider_id FROM model_runs ORDER BY id').map((r) => ({ ...r }));
const samples = (w: ReturnType<typeof world>) => all(w.s.db, 'SELECT used_pct, provider_id FROM limit_samples ORDER BY used_pct').map((r) => ({ ...r }));

test('with the engineer on Claude Code, the review gets the Reviewer\'s address and key, and the build gets none', (t) => {
  const w = world(t, { engineerKind: 'claude-code' });
  const build = w.toReview();
  assert.equal(build.payload.kind, 'build');
  assert.equal('connection' in build, false);
  const review = w.claim();
  assert.equal(review.payload.kind, 'review');
  assert.equal((review.payload as ReviewPayload).person_id, 'rev');
  assert.deepEqual(review.connection, REVIEWER_AT);
});

test('with two OpenAI-compatible providers, the build gets the engineer\'s address and key and the review the Reviewer\'s', (t) => {
  const w = world(t);
  assert.deepEqual(w.toReview().connection, ENGINEER_AT);
  assert.deepEqual(w.claim().connection, REVIEWER_AT);
});

test('with no working Reviewer, the review gets the assignee\'s address and key', (t) => {
  const w = world(t);
  w.s.db.prepare("UPDATE people SET working=0 WHERE id='rev'").run();
  w.toReview();
  const review = w.claim();
  assert.equal((review.payload as ReviewPayload).person_id, 'eng');
  assert.deepEqual(review.connection, ENGINEER_AT);
});

test('a review queued before its payload named a person still gets the assignee\'s address and key', (t) => {
  const w = world(t);
  // Both providers are of one kind, so only the person can tell them apart.
  w.toReview();
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.person_id') WHERE kind='review'").run();
  const review = w.claim();
  assert.equal(review.payload.kind, 'review');
  assert.equal('person_id' in review.payload, false);
  assert.deepEqual(review.connection, ENGINEER_AT);
});

test('each run and its usage figures are kept under the person it was for and their provider', (t) => {
  const w = world(t);
  const build = w.toReview();
  const review = w.claim();
  assert.equal(w.store(build, [modelRun(1, 'build')]), 1);
  assert.equal(w.store(review, [modelRun(2, 'review')]), 1);
  assert.deepEqual(runs(w), [
    { role: 'build', person_id: 'eng', provider_id: 'pv-eng' },
    { role: 'review', person_id: 'rev', provider_id: 'pv-rev' },
  ]);
  assert.deepEqual(samples(w), [{ used_pct: 1, provider_id: 'pv-eng' }, { used_pct: 2, provider_id: 'pv-rev' }]);
});

test('a review whose named person is gone is kept under the attempt\'s person', (t) => {
  const w = world(t);
  w.toReview();
  const review = w.claim();
  w.s.db.prepare("DELETE FROM people WHERE id='rev'").run();
  assert.equal(w.store(review, [modelRun(1, 'review')]), 1);
  assert.deepEqual(runs(w), [{ role: 'review', person_id: 'eng', provider_id: 'pv-rev' }]);
});

test('a run whose person has no provider of its kind is kept under the oldest provider of that kind', (t) => {
  for (const providerId of [null, 'pv-cli']) {
    const w = world(t);
    w.provider('pv-cli', 'claude-code', null, T0 - 1);
    w.toReview();
    w.s.db.prepare("UPDATE people SET provider_id=? WHERE id='rev'").run(providerId);
    const review = w.claim();
    assert.equal(w.store(review, [modelRun(2, 'review')]), 1);
    assert.deepEqual(runs(w), [{ role: 'review', person_id: 'rev', provider_id: 'pv-eng' }], String(providerId));
    assert.deepEqual(samples(w), [{ used_pct: 2, provider_id: 'pv-eng' }], String(providerId));
  }
});

test('no stored job holds either key', (t) => {
  const w = world(t);
  w.toReview();
  w.claim();
  const jobs = all(w.s.db, 'SELECT * FROM jobs');
  assert.equal(jobs.length, 3);
  const text = JSON.stringify(jobs);
  assert.equal(text.includes(ENGINEER_KEY), false);
  assert.equal(text.includes(REVIEWER_KEY), false);
});
