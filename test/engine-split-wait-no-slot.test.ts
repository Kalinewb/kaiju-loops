// A task that waits to be split stays true when nothing can be given out. With no free engineer it still says what holds its
// split; with no loop of its project running, the task's detail and Ask give the loop's reason, as for a ready task; and a
// pace wait on it speaks of the split, not of a next task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { setPhase } from '../server/engine/apply.ts';
import { finishWork } from '../server/engine/report.ts';
import type { AskAnswer } from '../shared/ask.ts';
import type { Cause } from '../shared/flow.ts';
import type { ClaimedJob, JobResult, RolePayload } from '../shared/runner-api.ts';
import type { TaskDetail } from '../shared/task-detail.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';

process.env.TZ = 'UTC';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const RESET = T0 + 90 * MIN; // 11:30
const LATER = T0 + 150 * MIN; // 12:30
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const limit = (resets_at: number): JobResult => ({ outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at, tech: 'said: limit' } });
const ACME = "Waiting for Acme's usage limit to reset at 11:30.";

interface Wait { phase: string; cause_code: string; cause_plain: string }
type Engineer = 'eng-a' | 'eng-b' | 'eng-cl';

/**
 * A running loop with two API addresses (Acme and Other) and one Claude Code, a product manager on Acme and an engineer on
 * each. N-1 used up its tries and waits for its split; no claim has been made since. Each of `blockers` has a build of its
 * own under way (N-2, N-3, …).
 */
function world(t: test.TestContext, blockers: Engineer[] = ['eng-a']) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } }); t.after(s.close);
  const ctx = makeCtx(s.db, c, s.dir);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare('UPDATE machines SET engineer_slots=5').run();
  seedProject(s.db, machine, { maxAttempts: 3, engineersMax: 5, files: ['one'] });
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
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
  const claim = (free = 1) => claimWork(ctx, machine, { free_engineer_slots: free, free_test_slots: 1 });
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
  const wait = (id = 'N-1') => one<Wait>(s.db, 'SELECT phase, cause_code, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  const phases = (id = 'N-1') => all(s.db, 'SELECT * FROM phases WHERE task_id=?', id).length;
  const splitJobs = () => all(s.db, "SELECT 1 FROM jobs WHERE json_extract(payload,'$.role_name')='split'").length;
  const jobs = () => all(s.db, 'SELECT 1 FROM jobs').length;
  /** As many engineer slots as there are builds under way: every one of them is used. */
  const fill = () => s.db.prepare("UPDATE machines SET engineer_slots=(SELECT count(*) FROM jobs WHERE state='leased')").run();
  /** A held task with this wait, as the engine writes it. */
  const heldWith = (cause: Cause) => {
    const id = task('eng-cl');
    s.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id=?").run(id);
    setPhase(s.db, { id, project_id: 'p1' }, { phase: 'held', cause }, c.now);
    return id;
  };
  assert.equal(wait().cause_code, 'split_waiting');
  assert.equal(splitJobs(), 0);
  return { s, c, ctx, claim, finish, running, task, give, heldWith, wait, phases, splitJobs, jobs, fill };
}
type World = ReturnType<typeof world>;

/** What the task's detail and Ask say about it, as the signed-in owner reads them. */
async function said(w: World, id = 'N-1') {
  const detail = await w.s.call('GET', `/api/tasks/${id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  const ask = await w.s.call('GET', '/api/ask?q=waiting&since=0');
  assert.equal(ask.status, 200, JSON.stringify(ask.json));
  const group = (ask.json as AskAnswer).groups.find((g) => g.tasks.some((x) => x.id === id));
  assert.ok(group, `${id} is in a group of Ask`);
  return { detail: (detail.json as TaskDetail).status.plain, ask: group.text.plain, together: group.tasks.map((x) => x.id) };
}

/** Says the same in both places. */
async function says(w: World, plain: string, id = 'N-1') {
  const got = await said(w, id);
  assert.equal(got.detail, plain, `detail of ${id}`);
  assert.equal(got.ask, plain, `Ask about ${id}`);
}

const written = (w: World) => ['tasks', 'phases', 'jobs', 'events', 'loops', 'questions'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));

const move = async (w: World, to: 'start' | 'stop') => {
  const r = await w.s.call('POST', `/api/loops/p1/${to}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
};

for (const [name, free] of [['every slot of the machine is in use', 1], ['the machine reports no free engineer', 0]] as const) {
  test(`when ${name}, a limit that has passed goes from the waiting task and a new one appears, and nothing is handed out`, (t) => {
    const w = world(t, ['eng-a', 'eng-b', 'eng-cl']);
    w.finish(w.running[0]!, limit(RESET));
    w.fill();
    let jobs = w.jobs();
    assert.equal(w.claim(free), null);
    assert.equal(w.wait().cause_plain, ACME);

    // The reset has passed, and nothing else holds the split: the time goes.
    w.c.now = RESET;
    assert.equal(w.claim(free), null);
    assert.equal(w.wait().cause_code, 'split_waiting');
    assert.equal(w.wait().phase, 'held');
    assert.equal(w.splitJobs(), 0);
    assert.equal(w.jobs(), jobs);

    // A new limit, on the provider the product manager now uses.
    w.finish(w.running[1]!, limit(LATER));
    w.s.db.prepare("UPDATE people SET provider_id='pv-b' WHERE id='pm1'").run();
    w.fill();
    jobs = w.jobs();
    assert.equal(w.claim(free), null);
    assert.equal(w.wait().cause_plain, "Waiting for Other's usage limit to reset at 12:30.");

    // And it goes again with every slot still in use.
    w.c.now = LATER;
    assert.equal(w.claim(free), null);
    assert.equal(w.wait().cause_code, 'split_waiting');
    assert.equal(w.splitJobs(), 0);
    assert.equal(w.jobs(), jobs);
  });
}

test('ten claims with no free engineer and nothing new write one wait and tell the screens once', (t) => {
  const w = world(t);
  w.finish(w.running[0]!, limit(RESET));
  const phases = w.phases();
  w.ctx.seen.length = 0;
  assert.equal(w.claim(0), null);
  const told = w.ctx.seen.length;
  assert.ok(told > 0, 'the open screens are told of the new wait');
  for (let i = 0; i < 9; i++) { w.c.tick(); assert.equal(w.claim(0), null); }
  assert.equal(w.wait().cause_plain, ACME);
  assert.equal(w.phases(), phases + 1);
  assert.equal(w.ctx.seen.length, told);
  assert.equal(w.splitJobs(), 0);
});

test("with the loop stopping or stopped the task gives the loop's reason, and once it runs the recorded wait again", async (t) => {
  const w = world(t);
  await w.s.login();
  w.finish(w.running[0]!, limit(RESET));
  assert.equal(w.claim(), null);
  const ready = w.task('eng-cl');
  w.s.db.prepare("UPDATE loops SET engineers_max=1").run();
  w.task('eng-cl', 'critical');
  assert.ok(w.claim(), 'a build is under way, so Stop only stops the loop taking more');
  await says(w, ACME);

  for (const reason of ['loop_stopping', 'loop_stopped_owner']) {
    await move(w, 'stop');
    const before = written(w);
    await says(w, words(reason).plain);
    assert.ok((await said(w)).together.includes(ready), 'in one group with the ready task, which gives the same reason');
    // A ready task's detail adds for how long after the reason.
    assert.ok((await said(w, ready)).detail.startsWith(words(reason).plain));
    assert.deepEqual(written(w), before, 'reading writes nothing');
    assert.equal(w.wait().cause_plain, ACME, 'the recorded wait stays');
  }

  await move(w, 'start');
  await says(w, ACME);
});

test('a running maintenance loop still splits the task, so a stopped Build loop is not given as its reason', async (t) => {
  const w = world(t);
  await w.s.login();
  w.s.db.prepare("UPDATE loops SET state='stopped'").run();
  w.s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, sort) VALUES ('second','p1','Look after','maintain','running',1)").run();
  await says(w, w.wait().cause_plain);
});

test('tasks that are not waiting for a split to begin keep their own words with a stopped loop', async (t) => {
  const w = world(t);
  await w.s.login();
  const job = w.claim()!;
  assert.equal((job.payload as RolePayload).role_name, 'split');
  const kept = w.heldWith({ code: 'split_waiting', params: { n: 3 } });
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(kept);
  const asked = w.heldWith({ code: 'held', params: { why: 'attempts used up' } });
  const stopped = w.heldWith({ code: 'held_stopped', params: {} });
  w.s.db.prepare("UPDATE loops SET state='stopped'").run();

  await says(w, words('split_waiting').plain); // its split job is open
  await says(w, words('held').plain, asked);
  await says(w, words('held_stopped').plain, stopped);
  // Ask groups a task the owner keeps under that; its detail keeps what was recorded.
  const owned = await said(w, kept);
  assert.equal(owned.detail, words('split_waiting').plain);
  assert.equal(owned.ask, words('assign_owner').plain);
});

test('the pace waits speak of the split only when asked to', () => {
  const pace = { used: 40, share: 25, next: '14:10' };
  const start = 'Keeping a steady pace, so the AI plan lasts all week: 40% of the weekly limit is used, and this loop may use 25% by now';
  assert.equal(words('waiting_pace', pace).plain, `${start}, so the next task starts at 14:10.`);
  assert.equal(words('waiting_pace', { ...pace, split: true }).plain, `${start}, so the task is split at 14:10.`);
  assert.equal(words('waiting_pace', { ...pace, split: true }).tech, words('waiting_pace', pace).tech);
  const reserve = { reserve: 50, job: 'maintain', next: '14:10' };
  assert.equal(words('waiting_reserve', reserve).plain, 'Build waits: the rest is kept for the maintenance loop. The next task starts at 14:10.');
  assert.equal(words('waiting_reserve', { ...reserve, split: true }).plain, 'Build waits: the rest is kept for the maintenance loop. The task is split at 14:10.');
  assert.equal(words('waiting_reserve', { ...reserve, split: true }).tech, words('waiting_reserve', reserve).tech);
});

for (const free of [1, 0]) {
  for (const code of ['waiting_pace', 'waiting_reserve'] as const) {
    test(`${code} names the split on a task waiting for one and the next task on a ready one (free engineers: ${free})`, (t) => {
      const w = world(t);
      // Half the week has passed and 40% of it is used: too much for a share of 50%, or for half of 100%.
      if (code === 'waiting_pace') w.s.db.prepare("UPDATE loops SET goal='steady', week_share=50").run();
      else {
        w.s.db.prepare("UPDATE loops SET goal='steady', week_share=100").run();
        w.s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, reserve_pct, sort) VALUES ('second','p1','Look after','maintain','running',50,1)").run();
      }
      w.s.db.prepare(`INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES ('pv-a','week',40,?,?)`).run(T0 + 3.5 * DAY, w.c.now);
      const ready = w.task('eng-a');
      assert.equal(w.claim(free), null);
      assert.equal(w.wait().cause_code, code);
      assert.equal(w.wait(ready).cause_code, code);
      const [split, next] = code === 'waiting_pace'
        ? [/, so the task is split at \d\d:\d\d on Tuesday\.$/, /, so the next task starts at \d\d:\d\d on Tuesday\.$/]
        : [/\. The task is split at \d\d:\d\d on Tuesday\.$/, /\. The next task starts at \d\d:\d\d on Tuesday\.$/];
      assert.match(w.wait().cause_plain, split);
      assert.match(w.wait(ready).cause_plain, next);
    });
  }
}
