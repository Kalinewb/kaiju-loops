// A task that waits to be split says what holds the split just now: the usage limit or the pace of the product manager's
// provider, or its own rest after a failure of the machine. When that is over it says again that it waits for the split, so
// that a person never reads that the product manager is working while nothing happens, or a time that has passed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setPhase } from '../server/engine/apply.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult, RolePayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const RESET = T0 + 90 * MIN; // 11:30
const LATER = T0 + 150 * MIN; // 12:30
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const ENV_FAILED: JobResult = { outcome: 'env_failed' };
const limit = (resets_at = RESET): JobResult => ({ outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at, tech: 'said: limit' } });

const ACME = "Waiting for Acme's usage limit to reset at 11:30.";

interface Wait { phase: string; cause_code: string; cause_tech: string; cause_plain: string }
type Engineer = 'eng-a' | 'eng-b' | 'eng-cl';

/**
 * A running loop with two API addresses (Acme and Other) and one Claude Code, a product manager on Acme and an engineer on
 * each. N-1 is built by the engineer on Claude Code. With `blockers`, those engineers each have a build of their own under
 * way (N-2, N-3, …) while N-1 uses up its tries, to hit a limit with later. N-1 ends up waiting for its split, and no claim
 * has been made since.
 */
function world(t: test.TestContext, blockers: Engineer[] = ['eng-a']) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine, { maxAttempts: 3, engineersMax: 5, files: ['one'] });
  for (const [id, kind, name, url] of [['pv-a', 'openai-compat', 'Acme', 'http://127.0.0.1:1111/v1'], ['pv-b', 'openai-compat', 'Other', 'http://127.0.0.1:2222/v1'], ['pv-cl', 'claude-code', 'Claude Code', null]] as const) {
    s.db.prepare('INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES (?,?,?,?,?,?)').run(id, kind, name, url, '[]', T0);
  }
  for (const [id, template, providerId] of [['pm1', 'pm', 'pv-a'], ['eng-a', 'engineer', 'pv-a'], ['eng-b', 'engineer', 'pv-b'], ['eng-cl', 'engineer', 'pv-cl']] as const) {
    s.db.prepare('INSERT INTO people (id, project_id, template, name, provider_id, working) VALUES (?,?,?,?,?,1)').run(id, 'p1', template, id, providerId);
  }
  const give = (taskId: string, personId: Engineer) => s.db.prepare("UPDATE tasks SET assignee_person_id=?, assign_mode='manual' WHERE id=?").run(personId, taskId);
  let seq = 1;
  const task = (personId: Engineer, priority = 'medium') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`], priority });
    give(id, personId);
    return id;
  };
  give('N-1', 'eng-cl');
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machine, job.id, { result });
  const running = blockers.map((engineer) => {
    const id = task(engineer, 'critical');
    const job = claim()!;
    assert.equal(job.payload.task.id, id);
    return job;
  });
  for (let i = 0; i < 3; i++) {
    const build = claim()!;
    assert.equal(build.payload.task.id, 'N-1');
    finish(build, BUILD_OK);
    finish(claim()!, CHECKS_FAILED);
  }
  const wait = (id = 'N-1') => one<Wait>(s.db, 'SELECT phase, cause_code, cause_tech, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const phases = (id = 'N-1') => all(s.db, 'SELECT * FROM phases WHERE task_id=?', id).length;
  const splitJobs = () => all<{ state: string }>(s.db, "SELECT state FROM jobs WHERE json_extract(payload,'$.role_name')='split'");
  const move = (providerId: string) => s.db.prepare("UPDATE people SET provider_id=? WHERE id='pm1'").run(providerId);
  /** Another task that used up its tries and waits for its split. */
  const waiting = () => {
    const id = task('eng-cl');
    s.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id=?").run(id);
    setPhase(s.db, { id, project_id: 'p1' }, { phase: 'held', cause: { code: 'split_waiting', params: { n: 3 } } }, c.now);
    return id;
  };
  assert.equal(wait().cause_code, 'split_waiting');
  assert.equal(splitJobs().length, 0);
  return { s, c, ctx, claim, finish, running, task, waiting, wait, phases, splitJobs, move };
}
type World = ReturnType<typeof world>;

/** The claim gives the product manager the split of this task. */
function givesSplit(w: World, id = 'N-1'): ClaimedJob {
  const job = w.claim();
  assert.ok(job, 'a job was handed out');
  assert.equal((job.payload as RolePayload).role_name, 'split');
  assert.equal(job.payload.task.id, id);
  assert.equal(w.wait(id).cause_code, 'split_waiting');
  return job;
}

function assertLimit(wait: Wait, plain = ACME, tech = 'provider limit (five_hour) until 11:30 · provider Acme') {
  assert.equal(wait.cause_code, 'waiting_limit');
  assert.equal(wait.phase, 'waiting_limit');
  assert.equal(wait.cause_plain, plain);
  assert.equal(wait.cause_tech, tech);
}

test("a limit hit by another job of the product manager's provider shows on the waiting task, and no split job is made", (t) => {
  const w = world(t);
  w.finish(w.running[0]!, limit());
  assert.equal(w.claim(), null);
  assertLimit(w.wait());
  assert.equal(w.splitJobs().length, 0);
});

test('a product manager moved to a provider that is held already waits for that one; moved to a free one, splits at once', (t) => {
  const w = world(t, ['eng-a', 'eng-b']);
  w.finish(w.running[0]!, limit());
  w.finish(w.running[1]!, limit(LATER));
  assert.equal(w.claim(), null);
  assertLimit(w.wait());
  w.move('pv-b');
  assert.equal(w.claim(), null);
  assertLimit(w.wait(), "Waiting for Other's usage limit to reset at 12:30.", 'provider limit (five_hour) until 12:30 · provider Other');
  w.move('pv-cl');
  givesSplit(w);
});

test('the limit shows until the reset, and at the reset the split job is given', (t) => {
  const w = world(t);
  w.finish(w.running[0]!, limit());
  assert.equal(w.claim(), null);
  w.c.now = RESET - 1;
  assert.equal(w.claim(), null);
  assertLimit(w.wait());
  w.c.now = RESET;
  givesSplit(w);
});

test('at the reset with all engineers busy the task waits for its split, not for a time that has passed', (t) => {
  const w = world(t);
  w.finish(w.running[0]!, limit());
  const other = w.task('eng-cl', 'critical');
  assert.equal(w.claim()!.payload.task.id, other);
  assertLimit(w.wait());
  w.s.db.prepare('UPDATE loops SET engineers_max=1').run();
  w.c.now = RESET;
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'split_waiting');
  assert.equal(w.wait().phase, 'held');
  assert.equal(w.splitJobs().length, 0);
});

test('while one split job is open, another waiting task still says what holds its split', (t) => {
  const w = world(t);
  givesSplit(w);
  const second = w.waiting();
  w.finish(w.running[0]!, limit());
  assert.equal(w.claim(), null);
  assertLimit(w.wait(second));
  assert.equal(w.wait('N-1').cause_code, 'split_waiting');
});

const sample = (w: World, used: number, resets: number) =>
  w.s.db.prepare(`INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES ('pv-a','week',?,?,?)`).run(used, resets, w.c.now);

test('a pace wait shows on the waiting task, and the task is still split when the pace allows it', (t) => {
  const w = world(t);
  // Half the week has passed: a steady loop with a share of 50% may have used 25%.
  w.s.db.prepare("UPDATE loops SET goal='steady', week_share=50").run();
  sample(w, 40, T0 + 3.5 * DAY);
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'waiting_pace');
  assert.match(w.wait().cause_plain, /^Keeping a steady pace, .*40% of the weekly limit is used.*the next task starts at /);
  assert.match(w.wait().cause_tech, /^steady pace: 40% of 25% used/);
  assert.equal(w.splitJobs().length, 0);
  w.c.now = T0 + 2.2 * DAY;
  givesSplit(w);
});

test('a wait for the share kept for another loop shows too, and the task is still split afterwards', (t) => {
  const w = world(t);
  w.s.db.prepare("UPDATE loops SET goal='steady', week_share=100").run();
  w.s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, reserve_pct, sort) VALUES ('second','p1','Look after','maintain','running',50,1)").run();
  sample(w, 40, T0 + 3.5 * DAY);
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'waiting_reserve');
  assert.match(w.wait().cause_plain, /^Build waits: the rest is kept for the maintenance loop\./);
  w.c.now = T0 + 2.2 * DAY;
  givesSplit(w);
});

test("a limit that lasts longer than the task's own rest is the one shown", (t) => {
  const w = world(t);
  w.finish(givesSplit(w), ENV_FAILED);
  assert.equal(w.wait().cause_code, 'waiting_retry');
  w.finish(w.running[0]!, limit());
  assert.equal(w.claim(), null);
  assertLimit(w.wait());
});

test("the task's own rest is shown when it lasts longer than the limit", (t) => {
  const w = world(t);
  w.finish(givesSplit(w), ENV_FAILED);
  const failed = w.c.now;
  w.finish(w.running[0]!, limit(failed + 2 * MIN));
  assert.equal(w.claim(), null);
  assert.equal(w.wait().cause_code, 'waiting_retry');
  // The limit is over and the rest is not.
  w.c.now = failed + 2 * MIN;
  w.claim();
  assert.equal(w.wait().cause_code, 'waiting_retry');
  assert.equal(w.splitJobs().length, 1);
});

test('a task the owner keeps and a task whose split job is open keep their wait', (t) => {
  const w = world(t);
  givesSplit(w);
  const kept = w.waiting();
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(kept);
  const before = [w.wait('N-1'), w.wait(kept)];
  w.finish(w.running[0]!, limit());
  w.claim();
  assert.deepEqual([w.wait('N-1'), w.wait(kept)], before);
  assert.deepEqual(w.splitJobs().map((j) => j.state), ['leased']);
});

test('a task whose split the machine stopped is not touched', (t) => {
  const w = world(t);
  for (let i = 0; i < 3; i++) {
    w.finish(givesSplit(w), ENV_FAILED);
    w.c.tick(6 * MIN);
  }
  assert.equal(w.wait().cause_code, 'split_machine_stopped');
  const before = w.wait();
  w.finish(w.running[0]!, limit());
  assert.equal(w.claim(), null);
  assert.deepEqual(w.wait(), before);
});

test('ten claims during one hold write one wait and tell the screens once', (t) => {
  const w = world(t);
  w.finish(w.running[0]!, limit());
  const phases = w.phases();
  w.ctx.seen.length = 0;
  assert.equal(w.claim(), null);
  const told = w.ctx.seen.length;
  assert.ok(told > 0, 'the open screens are told of the new wait');
  for (let i = 0; i < 9; i++) { w.c.tick(); assert.equal(w.claim(), null); }
  assert.equal(w.phases(), phases + 1);
  assert.equal(w.ctx.seen.length, told);
});

test('a limit on a provider the product manager does not use changes nothing', (t) => {
  const w = world(t, ['eng-b']);
  w.finish(w.running[0]!, limit());
  const phases = w.phases();
  givesSplit(w);
  assert.equal(w.phases(), phases);
});
