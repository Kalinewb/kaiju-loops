// A task that waits to be split cannot be split while its computer is away: its detail and Ask say that it waits for that
// computer, with its name and when it last answered, instead of naming the split or a time for it. With no loop of its
// project running the loop's reason stays. Worked out when read, so it is gone at the next heartbeat.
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
const BUILD_OK: JobResult = { outcome: 'ok', head_sha: 'abc1234', base_sha: 'def5678', files_changed: [] };
const CHECKS_FAILED: JobResult = { outcome: 'failed', failed: { cmd: 'npm test', exit: 1, output_tail: '' } };
const LIMIT: JobResult = { outcome: 'limit', files_changed: [], limit: { window: 'five_hour', resets_at: RESET, tech: 'said: limit' } };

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
  let seq = 1;
  const task = (priority = 'medium') => {
    const id = `N-${++seq}`;
    addTask(s.db, id, seq, { files: [`f${seq}`], priority });
    return id;
  };
  c.tick(5000);
  const claim = () => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machine, job.id, { result });
  for (let i = 0; i < 3; i++) {
    const build = claim()!;
    assert.equal(build.payload.task.id, 'N-1');
    finish(build, BUILD_OK);
    finish(claim()!, CHECKS_FAILED);
  }
  /** A held task with this wait, as the engine writes it. */
  const heldWith = (cause: Cause) => {
    const id = task();
    s.db.prepare("UPDATE tasks SET stage='held', attempts_count=3 WHERE id=?").run(id);
    setPhase(s.db, { id, project_id: 'p1' }, { phase: 'held', cause }, c.now);
    return id;
  };
  const wait = () => one<{ cause_code: string; cause_plain: string }>(s.db, "SELECT cause_code, cause_plain FROM phases WHERE task_id='N-1' AND ended_at IS NULL");
  assert.equal(wait().cause_code, 'split_waiting');
  await s.login();
  /** The computer stops answering; it last did some 20 minutes ago, on a whole minute. */
  const seen = () => Math.floor(c.now / MIN) * MIN - 20 * MIN;
  const sleep = (state = 'asleep') => s.db.prepare('UPDATE machines SET state=?, last_seen_at=?').run(state, seen());
  const heartbeat = async () => {
    const res = await s.withToken(token, 'POST', '/api/runner/heartbeat', { running: [] });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  };
  /** What the computer being away says now. */
  const away = () => words('waiting_machine_away', { machineName: 'Laptop', since: new Date(seen()).toISOString().slice(11, 16) }).plain;
  return { s, c, claim, finish, task, heldWith, wait, sleep, heartbeat, away };
}
type World = Awaited<ReturnType<typeof world>>;

/** What the task's detail and Ask say about it. */
async function said(w: World, id = 'N-1') {
  const detail = await w.s.call('GET', `/api/tasks/${id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.json));
  const ask = await w.s.call('GET', '/api/ask?q=waiting&since=0');
  assert.equal(ask.status, 200, JSON.stringify(ask.json));
  const group = (ask.json as AskAnswer).groups.find((g) => g.tasks.some((x) => x.id === id));
  assert.ok(group, `${id} is in a group of Ask`);
  return { detail: (detail.json as TaskDetail).status.plain, ask: group.text.plain, together: group.tasks.map((x) => x.id) };
}

async function says(w: World, plain: string, id = 'N-1') {
  const got = await said(w, id);
  assert.equal(got.detail, plain, `detail of ${id}`);
  assert.equal(got.ask, plain, `Ask about ${id}`);
}

const written = (w: World) => ['tasks', 'phases', 'events', 'jobs'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`));

const WAITS: [string, string, (w: World) => void][] = [
  ['nothing holds the split', 'split_waiting', () => {}],
  ['a usage limit with a time is recorded', 'waiting_limit', (w) => {
    w.task('critical');
    w.finish(w.claim()!, LIMIT);
    assert.equal(w.claim(), null);
  }],
  ['a pace wait with a time is recorded', 'waiting_pace', (w) => {
    // Half the week has passed and 40% of it is used: too much for a share of 50%.
    w.s.db.prepare("UPDATE loops SET goal='steady', week_share=50").run();
    w.s.db.prepare(`INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES ('pv-a','week',40,?,?)`).run(T0 + 3.5 * DAY, w.c.now);
    assert.equal(w.claim(), null);
  }],
];

for (const [name, code, arrange] of WAITS) {
  test(`when ${name}, a task waiting for its split says that its computer is away, until the next heartbeat`, async (t) => {
    const w = await world(t);
    arrange(w);
    assert.equal(w.wait().cause_code, code);
    const before = await said(w);
    assert.equal(before.detail, w.wait().cause_plain);

    w.sleep();
    const rows = written(w);
    assert.match(w.away(), /"Laptop".*since \d\d:\d\d\./);
    await says(w, w.away());
    assert.deepEqual(written(w), rows, 'reading writes nothing');

    await w.heartbeat();
    const after = await said(w);
    assert.equal(after.detail, before.detail);
    assert.equal(after.ask, before.ask);
  });
}

test('in Ask it is in one group with a ready task of the same project', async (t) => {
  const w = await world(t);
  const ready = w.task();
  w.sleep();
  const got = await said(w);
  assert.equal(got.ask, w.away());
  assert.deepEqual(got.together.sort(), ['N-1', ready]);
});

test("with every loop stopped the loop's reason is given, also while the computer is away", async (t) => {
  const w = await world(t);
  const r = await w.s.call('POST', '/api/loops/p1/stop');
  assert.equal(r.status, 200, JSON.stringify(r.json));
  w.sleep();
  await says(w, words('loop_stopped_owner').plain);
});

test('with Build stopped and a maintenance loop running, the computer is the reason', async (t) => {
  const w = await world(t);
  w.s.db.prepare("UPDATE loops SET state='stopped'").run();
  w.s.db.prepare("INSERT INTO loops (id, project_id, name, job, state, sort) VALUES ('second','p1','Look after','maintain','running',1)").run();
  w.sleep();
  await says(w, w.away());
});

test('tasks that are not waiting for a split to begin keep their own words while the computer is away', async (t) => {
  const w = await world(t);
  assert.equal((w.claim()!.payload as RolePayload).role_name, 'split');
  const kept = w.heldWith({ code: 'split_waiting', params: { n: 3 } });
  w.s.db.prepare('UPDATE tasks SET assignee_owner=1 WHERE id=?').run(kept);
  const asked = w.heldWith({ code: 'held', params: { why: 'attempts used up' } });
  const stopped = w.heldWith({ code: 'held_stopped', params: {} });
  const ids = ['N-1', kept, asked, stopped];
  const before = [];
  for (const id of ids) before.push(await said(w, id));
  w.sleep();
  for (const [i, id] of ids.entries()) assert.deepEqual(await said(w, id), before[i], id);
  assert.equal(before[0]!.detail, words('split_waiting').plain);
});

test("an 'offline' computer changes nothing", async (t) => {
  const w = await world(t);
  const before = await said(w);
  w.sleep('offline');
  assert.deepEqual(await said(w), before);
});
