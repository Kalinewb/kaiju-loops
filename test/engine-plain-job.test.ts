// The plain-words job in the engine (server/engine/plain-job.ts): after a failed try, and only when nothing else can start, a
// small model is asked to say in plain words what went wrong. Only the attempt's plain text ever changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { providerHolds } from '../server/engine/hold.ts';
import { createJob, finishJob, leaseJob } from '../server/engine/jobs.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { PLAIN_MAX_AGE_MS } from '../server/engine/plain-job.ts';
import { PLAIN_SCHEMA } from '../server/engine/plain.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult, PlainPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const KEY = 'not-a-real-key';
const SUMMARY = 'the save button writes nothing in src/save.ts';
const GOOD = 'The reviewer found that the save button does not save anything yet.';
const RESET = T0 + 90 * 60_000;
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const BLOCKED: JobResult = { outcome: 'ok', verdict: { pass: false, blocking: 1, findings: [{ severity: 'blocking', text: SUMMARY }], summary: SUMMARY } };
const ANSWERS: JobResult = { outcome: 'ok', answer: { plain: GOOD } };
const LIMIT: JobResult = { outcome: 'limit', limit: { window: 'five_hour', resets_at: RESET, tech: 'the provider said: limit' } };

const roleNameOf = (job: ClaimedJob | null) => (job?.payload as unknown as { role_name?: string } | undefined)?.role_name;
const plainOf = (job: ClaimedJob) => job.payload as unknown as PlainPayload;

/** A running loop with one task and, unless `provider` is false, an address provider that can answer. */
function world(t: test.TestContext, o: { provider?: boolean } = {}) {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  seedProject(s.db, machineId);
  const api = (id: string, at = T0) => {
    s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,'openai-compat',?,?,?,?)")
      .run(id, id, `http://127.0.0.1:1111/${id}`, JSON.stringify([{ id: 'm-strong', tier: 'strong' }, { id: `${id}-small`, tier: 'small' }]), at);
    saveProviderKey(s.dir, id, KEY);
  };
  if (o.provider !== false) api('pv-api');
  const claim = () => { c.tick(); return claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 }); };
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** Builds the next ready task and lets its tests pass; gives the review job. */
  const toReview = () => {
    finish(claim()!, BUILD_OK);
    finish(claim()!, { outcome: 'passed' });
    return claim()!;
  };
  /** A try of N-1 that the reviewer stops. The task is then the owner's to do, so nothing else can start. */
  const blocked = () => {
    finish(toReview(), BLOCKED);
    s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-1'").run();
  };
  const attempt = () => one<{ id: string; outcome: string; fail_code: string; fail_tech: string; fail_plain: string; fail_plain_by: string }>(
    s.db, "SELECT id, outcome, fail_code, fail_tech, fail_plain, fail_plain_by FROM attempts WHERE task_id='N-1' ORDER BY n DESC LIMIT 1");
  const jobCount = () => all(s.db, 'SELECT 1 FROM jobs').length;
  /** Everything the plain-words job must leave alone. */
  const untouched = () => JSON.stringify([
    all(s.db, 'SELECT * FROM tasks ORDER BY id'), all(s.db, 'SELECT * FROM phases ORDER BY rowid'), all(s.db, 'SELECT * FROM events ORDER BY rowid'),
    all(s.db, 'SELECT id, ended_at, outcome, counted, fail_code, fail_tech FROM attempts ORDER BY id'),
  ]);
  /** No job is made, and nothing at all is written. */
  const noJob = (what: string) => {
    const before = [jobCount(), untouched(), JSON.stringify(all(s.db, 'SELECT * FROM attempts'))];
    assert.equal(claim(), null, what);
    assert.deepEqual([jobCount(), untouched(), JSON.stringify(all(s.db, 'SELECT * FROM attempts'))], before, `${what}: something was written`);
  };
  return { s, c, ctx, machineId, api, claim, finish, toReview, blocked, attempt, jobCount, untouched, noJob };
}
type World = ReturnType<typeof world>;

test('after a blocked review the next claim is the plain-words job, and a good answer shows on the task', async (t) => {
  const w = world(t);
  w.blocked();
  const before = w.attempt();
  assert.equal(before.fail_plain_by, 'template');
  const job = w.claim()!;
  assert.equal(roleNameOf(job), 'plain');
  const p = plainOf(job);
  assert.ok(p.prompt.includes(JSON.stringify(before.fail_tech)), 'the prompt holds the technical text');
  assert.ok(p.prompt.includes(SUMMARY));
  assert.equal(p.attempt_id, before.id);
  assert.equal(p.person_id, null);
  assert.equal(p.provider_id, 'pv-api');
  assert.equal(p.project.key, 'N');
  assert.deepEqual(p.schema, PLAIN_SCHEMA);
  assert.deepEqual(p.role, { provider_kind: 'openai-compat', model: 'pv-api-small', tier: 'small', effort: 'low' });
  assert.equal(p.max_seconds, 60);
  assert.equal(p.max_usd, 0.05);
  assert.deepEqual(job.connection, { base_url: 'http://127.0.0.1:1111/pv-api', api_key: KEY });
  const row = one<{ task_id: string | null; attempt_id: string | null; state: string }>(w.s.db, 'SELECT task_id, attempt_id, state FROM jobs WHERE id=?', job.id);
  assert.deepEqual({ ...row }, { task_id: null, attempt_id: null, state: 'leased' });
  assert.equal(w.claim(), null, 'one is open already');

  w.ctx.seen.length = 0;
  w.finish(job, ANSWERS);
  assert.deepEqual(w.ctx.seen.filter((m) => m.topic === 'tasks').map((m) => m.project), ['N']);
  assert.equal(w.attempt().fail_plain_by, 'model');
  await w.s.login();
  const detail = (await w.s.call('GET', '/api/tasks/N-1')).json;
  assert.equal(detail.problem.plain, GOOD);
  assert.equal(detail.problem.tech, before.fail_tech);
  assert.equal(w.claim(), null, 'no second job for the attempt');
});

test('a ready task is handed out before the plain-words job', (t) => {
  const w = world(t);
  w.blocked();
  addTask(w.s.db, 'N-2', 2);
  assert.equal(w.claim()!.payload.kind, 'build');
  assert.equal(roleNameOf(w.claim()), 'plain');
});

test('no plain-words job while the runner has no free engineer slot', (t) => {
  const w = world(t);
  w.blocked();
  assert.equal(claimWork(w.ctx, w.machineId, { free_engineer_slots: 0, free_test_slots: 1 }), null);
  w.s.db.prepare('UPDATE machines SET engineer_slots=0').run();
  w.noJob('no slot on the machine');
});

const FAILS: [string, (w: World, job: ClaimedJob) => void][] = [
  ['an answer that is not plain', (w, job) => w.finish(job, { outcome: 'ok', answer: { plain: 'Run npm test in src/save.ts' } })],
  ['an answer of the wrong shape', (w, job) => w.finish(job, { outcome: 'ok', answer: 'nonsense' })],
  ['a limit', (w, job) => w.finish(job, LIMIT)],
  ['a failure of the machine', (w, job) => w.finish(job, { outcome: 'env_failed', detail: 'no disk' })],
  ['an error', (w, job) => { finishWork(w.ctx, w.machineId, job.id, { error: 'boom' }); }],
  ['a lost lease', (w) => { w.c.tick(w.ctx.leaseMs + 1); assert.equal(expireLeases(w.ctx).length, 1); }],
];
for (const [what, end] of FAILS) {
  test(`${what} keeps the template text, marks it 'fallback', and no second job is made`, (t) => {
    const w = world(t);
    w.blocked();
    const before = w.attempt();
    const job = w.claim()!;
    w.ctx.seen.length = 0;
    end(w, job);
    assert.deepEqual({ ...w.attempt() }, { ...before, fail_plain_by: 'fallback' });
    assert.ok(w.ctx.seen.some((m) => m.topic === 'tasks' && m.project === 'N'));
    w.c.now = RESET + 60_000; // a limit is over, so only the made job stands in the way
    w.noJob(what);
    // Even with the text marked 'template' again, the attempt has had its one job.
    w.s.db.prepare("UPDATE attempts SET fail_plain_by='template'").run();
    w.noJob(`${what}, once more`);
  });
}

test('a text that is no longer the template\'s is not touched by a late answer', (t) => {
  const w = world(t);
  w.blocked();
  const job = w.claim()!;
  w.s.db.prepare("UPDATE attempts SET fail_plain='Written by someone else.', fail_plain_by='model'").run();
  w.ctx.seen.length = 0;
  w.finish(job, LIMIT);
  assert.equal(w.attempt().fail_plain, 'Written by someone else.');
  assert.equal(w.attempt().fail_plain_by, 'model');
  assert.equal(w.ctx.seen.filter((m) => m.topic === 'tasks').length, 0);
});

test('a failed build and a failure of the machine are rewritten too, also while the loop is stopping', (t) => {
  for (const code of ['build_failed', 'env_failed']) {
    const w = world(t);
    w.blocked();
    w.s.db.prepare('UPDATE attempts SET fail_code=?').run(code);
    w.s.db.prepare("UPDATE loops SET state='stopping'").run();
    assert.equal(roleNameOf(w.claim()), 'plain', code);
  }
});

const sampleMarker = (w: World, o: { projects?: string[]; machines?: string[] }) =>
  w.s.db.prepare("INSERT INTO settings (key, value) VALUES ('sample_data', ?)")
    .run(JSON.stringify({ projects: o.projects ?? [], machines: o.machines ?? [], providers: [], live: 'nothing' }));
/** A finished job of this provider that hit its usage limit, so the provider is held until RESET. */
function limitProvider(w: World) {
  const id = createJob(w.s.db, { kind: 'role', projectId: 'p1', machineId: w.machineId, payload: { kind: 'role', role_name: 'lead', provider_id: 'pv-api', role: { provider_kind: 'openai-compat' } } }, w.c.now);
  leaseJob(w.s.db, id, w.c.now, w.ctx.leaseMs);
  finishJob(w.s.db, id, w.machineId, 'done', LIMIT, w.c.now);
  assert.equal(providerHolds(w.s.db, w.machineId, w.c.now).length, 1);
}

const NONE: [string, (w: World) => void][] = [
  ['the tests failed', (w) => w.s.db.prepare("UPDATE attempts SET fail_code='checks_failed'").run()],
  ['a merge conflict', (w) => w.s.db.prepare("UPDATE attempts SET fail_code='conflict'").run()],
  ['an older attempt of the task', (w) => w.s.db.prepare("INSERT INTO attempts (id, task_id, n, started_at) VALUES ('later','N-1',2,?)").run(w.c.now)],
  ['a try that ended more than 24 hours ago', (w) => { w.c.tick(PLAIN_MAX_AGE_MS + 1); }],
  ['a stopped loop', (w) => w.s.db.prepare("UPDATE loops SET state='stopped'").run()],
  ['a sample machine', (w) => sampleMarker(w, { machines: [w.machineId] })],
  ['a sample project', (w) => sampleMarker(w, { projects: ['p1'] })],
  ['no usable provider', (w) => w.s.db.prepare('UPDATE providers SET base_url=NULL').run()],
  ['a provider held by a limit', limitProvider],
  ['a provider held by the pace', (w) => {
    w.s.db.prepare("UPDATE loops SET goal='steady', week_share=10").run();
    w.s.db.prepare(`INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES ('pv-api','week',99,?,?)`).run(w.c.now + 86_400_000, w.c.now);
  }],
];
for (const [what, spoil] of NONE) {
  test(`no plain-words job for ${what}`, (t) => {
    const w = world(t);
    w.blocked();
    spoil(w);
    w.noJob(what);
  });
}

test('a limit of the plain-words job holds its provider, not the task\'s own last attempt', (t) => {
  const w = world(t);
  w.blocked();
  w.finish(w.claim()!, LIMIT);
  assert.equal(providerHolds(w.s.db, w.machineId, w.c.now)[0].providerId, 'pv-api');
  // The task has nobody with that provider, so it starts at once.
  w.s.db.prepare("UPDATE tasks SET assignee_owner=0 WHERE id='N-1'").run();
  assert.equal(w.claim()!.payload.kind, 'build');
});

/** A product manager whose own provider, of the same kind, is not the one the job picks. */
function addPm(w: World) {
  w.api('pv-pm', T0 + 1);
  w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier, effort) VALUES ('pm1','p1','pm','Product manager','pv-pm','strong','high')").run();
}
const run = (w: World, job: ClaimedJob) => storeEvents(w.ctx, w.machineId, job.id, [{ id: 'run-1', kind: 'model_run', data: {
  role: 'pm', provider_kind: 'openai-compat', model_id: 'pv-api-small', effort: 'low', started_at: w.c.now, ended_at: w.c.now + 1, cost_usd: 0.01,
  cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: 0, state: 'ok',
} }]);
const storedRun = (w: World) => ({ ...one(w.s.db, 'SELECT project_id, person_id, provider_id, task_id, attempt_id, cost_usd FROM model_runs') });

test('the run is kept under the project, the product manager and the named provider', (t) => {
  const w = world(t);
  w.blocked();
  addPm(w);
  const job = w.claim()!;
  assert.equal(plainOf(job).person_id, 'pm1');
  assert.equal(plainOf(job).provider_id, 'pv-api');
  assert.deepEqual(job.connection, { base_url: 'http://127.0.0.1:1111/pv-api', api_key: KEY });
  run(w, job);
  assert.deepEqual(storedRun(w), { project_id: 'p1', person_id: 'pm1', provider_id: 'pv-api', task_id: null, attempt_id: null, cost_usd: 0.01 });
  w.finish(job, LIMIT);
  assert.equal(providerHolds(w.s.db, w.machineId, w.c.now)[0].providerId, 'pv-api');
});

test('a run whose named provider is gone is not moved to the product manager\'s', (t) => {
  const w = world(t);
  w.blocked();
  addPm(w);
  const job = w.claim()!;
  w.s.db.prepare("DELETE FROM providers WHERE id='pv-api'").run();
  run(w, job);
  assert.equal(one<{ provider_id: string | null }>(w.s.db, 'SELECT provider_id FROM model_runs').provider_id, null);
});

test('the task, its phases and the attempt\'s outcome are the same before and after', (t) => {
  const w = world(t);
  w.blocked();
  const before = w.untouched();
  const job = w.claim()!;
  assert.equal(w.untouched(), before);
  w.finish(job, ANSWERS);
  assert.equal(w.untouched(), before);
  assert.equal(w.attempt().fail_plain, GOOD);
});
