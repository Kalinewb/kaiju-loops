// Usage limits and pace are judged per provider: with two providers of one kind (two OpenAI-compatible addresses), a limit
// or a pace wait on one holds only the work of the people who use it (docs/ARCHITECTURE.md section 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setPhase, getTask } from '../server/engine/apply.ts';
import { providerHolds } from '../server/engine/hold.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const RESET = T0 + 90 * MIN; // 11:30
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const limit = (resets_at = RESET): JobResult => ({ outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at, tech: 'openai-compat said: limit' } });

/** A running loop with two OpenAI-compatible providers, pv-a and pv-b, and no people or tasks of its own yet. */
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
  /** Gives a task to a person, as the owner does, so that no rule moves it. */
  const give = (taskId: string, personId: string) => s.db.prepare("UPDATE tasks SET assignee_person_id=?, assign_mode='manual' WHERE id=?").run(personId, taskId);
  const task = (n: number, personId: string) => { addTask(s.db, `N-${n}`, n, { files: [`f${n}`] }); give(`N-${n}`, personId); };
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  const sample = (providerId: string, window: 'week' | 'five_hour', used: number, resets: number) =>
    s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run(providerId, window, used, resets, T0);
  const wait = (taskId: string) => one<{ phase: string; cause_code: string; cause_tech: string; cause_plain: string } | undefined>(s.db, 'SELECT * FROM phases WHERE task_id=? AND ended_at IS NULL', taskId);
  const holds = () => providerHolds(s.db, machineId, c.now).map((h) => [h.provider, h.providerId, h.until]);
  return { s, c, ctx, machineId, person, give, task, claim, finish, sample, wait, holds };
}
type World = ReturnType<typeof world>;

/** Engineers on each provider, with N-1 for the one on pv-a. */
function engineers(t: test.TestContext) {
  const w = world(t);
  w.person('eng-a', 'engineer', 'pv-a');
  w.person('eng-b', 'engineer', 'pv-b');
  w.give('N-1', 'eng-a');
  return w;
}

const taskOf = (job: ClaimedJob | null) => job?.payload.task.id;
const kindOf = (job: ClaimedJob | null) => job?.payload.kind;

test('a build that hit a limit on one address holds that address only', (t) => {
  const w = engineers(t);
  w.finish(w.claim()!, limit());
  w.task(2, 'eng-a');
  w.task(3, 'eng-b');
  assert.deepEqual(w.holds(), [['openai-compat', 'pv-a', RESET]]);
  const next = w.claim();
  assert.equal(taskOf(next), 'N-3');
  assert.equal(kindOf(next), 'build');
  assert.equal(w.claim(), null);
  for (const id of ['N-1', 'N-2']) assert.equal(w.wait(id)?.cause_code, 'waiting_limit', id);
  w.c.now = RESET;
  assert.ok(['N-1', 'N-2'].includes(taskOf(w.claim())!));
});

/** N-1 (engineer on pv-a) as far as a queued review by the Reviewer on pv-b, after N-2's build for `limited` hit the limit. */
function queuedReview(t: test.TestContext, limited: 'eng-a' | 'eng-b') {
  const w = engineers(t);
  w.person('rev', 'reviewer', 'pv-b');
  w.task(2, limited);
  const builds = [w.claim()!, w.claim()!];
  const byId = (id: string) => builds.find((j) => taskOf(j) === id)!;
  w.finish(byId('N-1'), BUILD_OK);
  const checks = w.claim()!;
  assert.equal(kindOf(checks), 'checks');
  w.finish(byId('N-2'), limit());
  w.finish(checks, { outcome: 'passed' });
  return w;
}

test('a queued review waits when the Reviewer\'s own address hit the limit', (t) => {
  const w = queuedReview(t, 'eng-b');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1')?.cause_code, 'waiting_limit');
  w.c.now = RESET;
  const review = w.claim();
  assert.equal(kindOf(review), 'review');
  assert.equal(taskOf(review), 'N-1');
});

test('a queued review is handed out when only the engineer\'s address hit the limit', (t) => {
  const w = queuedReview(t, 'eng-a');
  const review = w.claim();
  assert.equal(kindOf(review), 'review');
  assert.equal(taskOf(review), 'N-1');
});

test('a queued review that names no person is judged by the address of the task\'s person', (t) => {
  for (const [limited, held] of [['eng-a', true], ['eng-b', false]] as const) {
    const w = queuedReview(t, limited);
    w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.person_id') WHERE kind='review'").run();
    assert.equal(kindOf(w.claim()) === 'review', !held, limited);
  }
});

test('a limit hit by a review belongs to the Reviewer\'s address, not the engineer\'s', (t) => {
  const w = engineers(t);
  w.person('rev', 'reviewer', 'pv-b');
  w.finish(w.claim()!, BUILD_OK);
  w.finish(w.claim()!, { outcome: 'passed' });
  const review = w.claim()!;
  assert.equal(kindOf(review), 'review');
  w.finish(review, limit());
  assert.deepEqual(w.holds(), [['openai-compat', 'pv-b', RESET]]);
  w.task(2, 'eng-b');
  w.task(3, 'eng-a');
  assert.equal(taskOf(w.claim()), 'N-3');
  assert.equal(w.wait('N-2')?.cause_code, 'waiting_limit');
});

test('a steady loop ahead of its line on one address holds only that person\'s task', (t) => {
  const w = engineers(t);
  w.s.db.prepare("UPDATE loops SET goal='steady', week_share=100").run();
  w.sample('pv-a', 'week', 60, T0 + 3.5 * DAY);
  w.task(2, 'eng-b');
  assert.equal(taskOf(w.claim()), 'N-2');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1')?.cause_code, 'waiting_pace');
});

test('a pace mode reads the 5-hour figure of the person\'s own address', (t) => {
  const w = engineers(t);
  w.s.db.prepare("UPDATE loops SET goal='five_hour'").run();
  w.sample('pv-a', 'five_hour', 60, T0 + 2.5 * HOUR);
  w.sample('pv-b', 'five_hour', 10, T0 + 2.5 * HOUR);
  w.task(2, 'eng-b');
  assert.equal(taskOf(w.claim()), 'N-2');
  assert.equal(w.claim(), null);
  assert.equal(w.wait('N-1')?.cause_code, 'waiting_pace');
  assert.match(w.wait('N-1')!.cause_tech, /60% of 50% used/);
});

test('a queued review is paced by the Reviewer\'s address', (t) => {
  for (const [ahead, held] of [['pv-b', true], ['pv-a', false]] as const) {
    const w = engineers(t);
    w.person('rev', 'reviewer', 'pv-b');
    w.s.db.prepare("UPDATE loops SET goal='five_hour'").run();
    w.finish(w.claim()!, BUILD_OK);
    w.finish(w.claim()!, { outcome: 'passed' });
    w.sample(ahead, 'five_hour', 60, T0 + 2.5 * HOUR);
    assert.equal(kindOf(w.claim()) === 'review', !held, ahead);
  }
});

/** The three jobs that have no engineer: each is given to a person on pv-a while nothing is ready to build. */
const ROLE_JOBS = [
  { name: 'triage', template: 'product-manager', role: 'pm', prepare: (w: World) => { w.s.db.prepare("UPDATE tasks SET stage='triage' WHERE id='N-1'").run(); } },
  {
    name: 'split', template: 'product-manager', role: 'split', prepare: (w: World) => {
      w.s.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id='N-1'").run();
      setPhase(w.s.db, getTask(w.s.db, 'N-1')!, { phase: 'held', cause: { code: 'split_waiting', params: { n: 3 } } }, w.c.now);
    },
  },
  {
    name: 'lead', template: 'lead', role: 'lead', prepare: (w: World) => {
      w.s.db.prepare("UPDATE people SET runs='every_minutes', runs_arg=10 WHERE id='boss'").run();
      w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-1'").run();
    },
  },
] as const;

for (const job of ROLE_JOBS) {
  for (const [limited, held] of [['eng-b', false], ['eng-a', true]] as const) {
    test(`a ${job.name} job is ${held ? 'held' : 'not held'} by a limit on ${held ? 'its own person\'s address' : 'an address its person does not use'}`, (t) => {
      const w = engineers(t);
      w.give('N-1', 'eng-a');
      w.task(2, limited);
      // The limit comes from a build, before the role's person has anything to do.
      w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
      w.finish(w.claim()!, limit());
      w.s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-2'").run();
      w.s.db.prepare("UPDATE tasks SET stage='ready' WHERE id='N-1'").run();
      w.person('boss', job.template, 'pv-a');
      job.prepare(w);
      const next = w.claim();
      if (held) assert.equal(next, null);
      else assert.equal((next!.payload as { role_name?: string }).role_name, job.role);
    });
  }
}

test('a limit of a job that names a kind but no person holds everybody of that kind', (t) => {
  const w = engineers(t);
  const build = w.claim()!;
  w.s.db.prepare('UPDATE attempts SET person_id=NULL').run();
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.provider_id')").run();
  w.finish(build, limit());
  w.task(2, 'eng-a');
  w.task(3, 'eng-b');
  assert.deepEqual(w.holds(), [['openai-compat', null, RESET]]);
  assert.equal(w.claim(), null);
  for (const id of ['N-2', 'N-3']) assert.equal(w.wait(id)?.cause_code, 'waiting_limit', id);
});

test('a limit of a person who has since moved to another kind of provider holds everybody of the job\'s kind', (t) => {
  const w = engineers(t);
  const build = w.claim()!;
  w.s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('pv-c','claude-code','pv-c',?)").run(T0);
  w.s.db.prepare("UPDATE people SET provider_id='pv-c' WHERE id='eng-a'").run();
  w.s.db.prepare("UPDATE jobs SET payload = json_remove(payload, '$.provider_id')").run();
  w.finish(build, limit());
  assert.deepEqual(w.holds(), [['openai-compat', null, RESET]]);
});

for (const [name, first, second] of [['the longer one first', RESET + 30 * MIN, RESET], ['the longer one last', RESET, RESET + 30 * MIN]] as const) {
  test(`of two limits on one address the one that lifts last counts, ${name}`, (t) => {
    const w = engineers(t);
    w.task(2, 'eng-a');
    const a = w.claim()!, b = w.claim()!;
    w.finish(a, limit(first));
    w.c.tick();
    w.finish(b, limit(second));
    assert.deepEqual(w.holds(), [['openai-compat', 'pv-a', RESET + 30 * MIN]]);
    w.task(3, 'eng-a');
    w.c.now = RESET + 30 * MIN - 1;
    assert.equal(w.claim(), null);
    assert.equal(w.wait('N-3')?.cause_code, 'waiting_limit');
    w.c.now = RESET + 30 * MIN;
    assert.equal(kindOf(w.claim()), 'build');
    assert.equal(all(w.s.db, "SELECT 1 FROM jobs WHERE kind='build'").length, 3);
  });
}
