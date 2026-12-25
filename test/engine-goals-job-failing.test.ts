// Planning from the goals does not repeat a run that keeps failing: after 3 failures in a row it rests, says so once, and is
// tried again when a goal changes, a task is merged or a day has passed. Its prompt names a bounded number of tasks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { GOALS_JOBS } from '../server/engine/goals-job.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { applyGoals, buildGoalsPrompt } from '../server/engine/roles/goals.ts';
import { ENV_FAILED_CAP } from '../shared/flow.ts';
import type { ClaimedJob, FinishRequest } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ENV: FinishRequest = { result: { outcome: 'env_failed', detail: 'the login is broken' } };
const FAILED: FinishRequest = { error: 'the machine fell over' };
const LIMIT: FinishRequest = { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' }, detail: 'limit' } };
const EMPTY: FinishRequest = { result: { outcome: 'ok', answer: { new_tasks: [] } } };
const UNUSABLE: FinishRequest = { result: { outcome: 'error', detail: 'no data' } };

/** A running loop with a product manager who is due: its only task, N-1, is merged and its one goal is open. */
function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 2 });
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, instructions, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'Make the battery easy to read',?)").run(c.now);
  c.tick(5000);

  const claim = (): ClaimedJob | null => claimWork(ctx, m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  const jobs = () => all<{ id: string; created_at: number }>(s.db, `SELECT id, created_at FROM jobs WHERE ${GOALS_JOBS} ORDER BY created_at, rowid`);
  const events = () => all<any>(s.db, "SELECT * FROM events WHERE text_code='pm_goals_failed' ORDER BY at, rowid");
  /** When the newest goals job was made. */
  const madeAt = () => jobs().at(-1)!.created_at;
  /** A goals job is handed out now, and ends with `body` a minute later; 'lost' lets its lease run out instead. */
  const run = (body: FinishRequest | 'lost') => {
    const job = claim();
    assert.ok(job, 'a goals job was handed out');
    assert.equal((job.payload as { role_name?: string }).role_name, 'goals');
    if (body === 'lost') { c.tick(ctx.leaseMs + MINUTE); expireLeases(ctx); } else { c.tick(MINUTE); finishWork(ctx, m.machine_id, job.id, body); }
  };
  /** Nothing is handed out `since` after the newest run was made. */
  const nothingAt = (since: number, why = '') => {
    c.now = madeAt() + since;
    assert.equal(claim(), null, `${why} after ${since / MINUTE} minutes`);
  };
  /** Runs one more, `since` after the newest run was made. */
  const runAfter = (since: number, body: FinishRequest | 'lost') => { c.now = madeAt() + since; run(body); };
  /** Fails often enough that the planning rests. */
  const rest = () => {
    run(ENV);
    for (let i = 1; i < ENV_FAILED_CAP; i++) runAfter(10 * MINUTE, ENV);
  };
  return { s, c, ctx, claim, jobs, events, run, runAfter, nothingAt, rest };
}
type W = ReturnType<typeof world>;

test('after 1 and 2 failures it is asked again in 10 minutes; the third says once that it rests, and no job follows for 23 hours', (t) => {
  const w = world(t);
  w.run(ENV);
  assert.equal(w.events().length, 0);
  w.nothingAt(10 * MINUTE - 1);
  w.runAfter(10 * MINUTE, ENV);
  assert.equal(w.events().length, 0);
  w.ctx.seen.length = 0;
  w.runAfter(10 * MINUTE, ENV);

  const [event, ...more] = w.events();
  assert.equal(more.length, 0);
  assert.deepEqual([event.project_id, event.task_id, event.actor_kind, event.kind], ['p1', null, 'system', 'moved']);
  assert.match(event.text_tech, /3 time\(s\) in a row/);
  assert.match(event.text_tech, /the login is broken/);
  assert.equal(event.text_plain, 'Planning from the goals failed 3 times in a row, so it rests. It is tried again when you change your goals or your plan, when a task is merged, or after a day.');
  assert.ok(w.ctx.seen.some((x) => x.topic === 'events'), 'the open screens are told');

  for (const since of [10 * MINUTE, HOUR, 23 * HOUR, DAY - 1]) w.nothingAt(since);
  assert.equal(w.jobs().length, 3);
  assert.equal(w.events().length, 1);
});

const LIFTS: [string, (w: W) => void][] = [
  ['a changed goal', (w) => { w.s.db.prepare("UPDATE goals SET title='Make the battery plain' WHERE id='g1'").run(); }],
  ['a merged task', (w) => { w.s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-1'").run(w.c.now); }],
];

test('a changed goal or a merged task ends the rest, and a fresh row of 3 failures is needed before the next', (t) => {
  for (const [name, lift] of LIFTS) {
    const w = world(t);
    w.rest();
    w.nothingAt(HOUR, name);
    lift(w);
    w.run(ENV);
    w.runAfter(10 * MINUTE, ENV);
    assert.equal(w.events().length, 1, `${name}: two fresh failures are no rest`);
    w.runAfter(10 * MINUTE, ENV);
    assert.equal(w.events().length, 2, name);
    assert.match(w.events()[1].text_plain, /failed 3 times/, name);
    w.nothingAt(HOUR, name);
  }
});

test('a change before the third failure starts the row anew', (t) => {
  for (const [name, change] of LIFTS) {
    const w = world(t);
    w.run(ENV);
    w.runAfter(10 * MINUTE, ENV);
    change(w);
    w.runAfter(10 * MINUTE, ENV);
    w.runAfter(10 * MINUTE, ENV);
    assert.equal(w.events().length, 0, name);
    w.runAfter(10 * MINUTE, ENV);
    assert.equal(w.events().length, 1, name);
  }
});

test('a failure after the 24-hour rest rests again, with one more event', (t) => {
  const w = world(t);
  w.rest();
  w.nothingAt(DAY - 1);
  w.runAfter(DAY, ENV);
  assert.equal(w.events().length, 2);
  assert.match(w.events()[1].text_plain, /failed 4 times in a row/);
  w.nothingAt(10 * MINUTE);
  w.nothingAt(DAY - 1);
  w.runAfter(DAY, EMPTY);
  assert.equal(w.events().length, 2);
});

test('a usage limit or a lost lease between failures neither counts nor ends the row', (t) => {
  for (const [name, between] of [['limit', LIMIT], ['lost lease', 'lost']] as const) {
    const w = world(t);
    w.run(ENV);
    w.runAfter(10 * MINUTE, ENV);
    // A limit with no reset time holds the provider for 15 minutes.
    w.runAfter(10 * MINUTE, between);
    assert.equal(w.events().length, 0, `${name} does not count`);
    w.runAfter(30 * MINUTE, ENV);
    assert.equal(w.events().length, 1, `${name} does not end the row`);
    w.nothingAt(HOUR, name);
    // The one run after the rest meets it: it is tried again after the usual wait.
    w.runAfter(DAY, between);
    w.runAfter(30 * MINUTE, ENV);
    assert.equal(w.events().length, 2, name);
  }
});

test('an answer ends the row', (t) => {
  for (const [name, answer] of [['ok', { result: { outcome: 'ok', answer: { new_tasks: 'all' } } }], ['error', UNUSABLE]] as [string, FinishRequest][]) {
    const w = world(t);
    w.run(ENV);
    w.runAfter(10 * MINUTE, ENV);
    w.runAfter(10 * MINUTE, answer);
    // An answer that made no task stands for a day.
    w.runAfter(DAY, ENV);
    w.runAfter(10 * MINUTE, ENV);
    assert.equal(w.events().length, 0, name);
    w.runAfter(10 * MINUTE, ENV);
    assert.equal(w.events().length, 1, name);
    assert.match(w.events()[0].text_plain, /failed 3 times/, name);
  }
});

test('a failed job and a failure of the machine both count, also mixed', (t) => {
  for (const row of [[FAILED, FAILED, FAILED], [ENV, FAILED, ENV], [FAILED, ENV, FAILED]]) {
    const w = world(t);
    w.run(row[0]!);
    w.runAfter(10 * MINUTE, row[1]!);
    w.runAfter(10 * MINUTE, row[2]!);
    assert.equal(w.events().length, 1);
    assert.match(w.events()[0].text_tech, row[2] === FAILED ? /the machine fell over/ : /the login is broken/);
    assert.doesNotMatch(w.events()[0].text_plain, /fell over|login/);
    w.nothingAt(HOUR);
  }
});

test('damaged stored results and payloads do not throw, and another project\'s failures do not count', (t) => {
  const w = world(t);
  w.s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','OT','Other',0)").run();
  const old = (id: string, project: string, state: string, payload: string, result: string | null, ago: number) =>
    w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at, ended_at, result) VALUES (?,'role',?,?,?,?,?,?)")
      .run(id, project, payload, state, w.c.now - ago, w.c.now - ago, result);
  const good = JSON.stringify({ role_name: 'goals', goals: [{ id: 'g1', title: 'Make the battery easy to read' }] });
  for (let i = 1; i <= 5; i++) old(`other-${i}`, 'p2', 'failed', good, null, HOUR + i);
  const damaged: [string, string | null][] = [[good, '"nothing"'], [good, 'null'], [good, '[0]'], [good, null], [good, '{"outcome":5}']];
  damaged.forEach(([payload, result], i) => old(`damaged-${i}`, 'p1', 'done', payload, result, 2 * HOUR + i));
  old('bad-payload-1', 'p1', 'failed', '{"role_name":"goals","goals":5}', '5', 3 * HOUR);
  old('bad-payload-2', 'p1', 'failed', '{"role_name":"goals"}', null, 4 * HOUR);
  w.run(ENV);
  w.runAfter(10 * MINUTE, ENV);
  assert.equal(w.events().length, 0, 'neither the other project\'s failures nor the damaged rows count');
  w.runAfter(10 * MINUTE, ENV);
  assert.equal(w.events().length, 1);
  assert.match(w.events()[0].text_plain, /failed 3 times/);
});

/** 100 unfinished tasks, N-2 to N-101, of which the first 50 or every other one is held. */
function crowd(t: test.TestContext, held: (seq: number) => boolean, total = 100) {
  const w = world(t);
  for (let seq = 2; seq <= total + 1; seq++) addTask(w.s.db, `N-${seq}`, seq, { stage: held(seq) ? 'held' : 'ready', title: `Open ${seq}.` });
  const data = () => {
    const prompt = buildGoalsPrompt(w.s.db, 'p1')!;
    return JSON.parse(prompt.slice(prompt.indexOf('\n{\n') + 1));
  };
  return { ...w, data };
}

test('the prompt names at most 60 unfinished tasks: those not held first, then the newest, in their order', (t) => {
  const w = crowd(t, (seq) => seq % 2 === 0);
  const data = w.data();
  const seqs = (data.unfinished_tasks as { title: string; stage: string }[]).map((x) => Number(x.title.slice(5, -1)));
  assert.equal(seqs.length, 60);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  for (let seq = 3; seq <= 101; seq += 2) assert.ok(seqs.includes(seq), `the task ${seq} is not held`);
  // The 10 places left go to the newest held ones.
  assert.deepEqual(seqs.filter((n) => n % 2 === 0), [82, 84, 86, 88, 90, 92, 94, 96, 98, 100]);
  assert.equal(data.unfinished_tasks_not_shown, 40);
  assert.deepEqual(Object.keys(data.unfinished_tasks[0]), ['title', 'stage']);

  const newest = crowd(t, () => false).data();
  assert.equal(newest.unfinished_tasks[0].title, 'Open 42.');
  assert.equal(newest.unfinished_tasks.at(-1).title, 'Open 101.');
});

test('with 60 unfinished tasks all are named and nothing is said to be left out', (t) => {
  const data = crowd(t, (seq) => seq % 2 === 0, 60).data();
  assert.equal(data.unfinished_tasks.length, 60);
  assert.equal('unfinished_tasks_not_shown' in data, false);
});

test('a title equal to an unfinished task that was not shown is still left out', (t) => {
  const w = crowd(t, (seq) => seq <= 51);
  assert.ok(!buildGoalsPrompt(w.s.db, 'p1')!.includes('Open 2.'));
  const result = applyGoals(w.ctx, 'p1', { new_tasks: [{ title: 'open 2.', description: 'Again.', goal: 'g1' }] });
  assert.deepEqual(result, { ok: true, ids: [], left_out: 1 });
  assert.equal(one<{ n: number }>(w.s.db, "SELECT count(*) AS n FROM tasks WHERE source='pm'").n, 0);
});
