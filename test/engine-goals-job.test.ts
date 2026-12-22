// When the queue runs low, the product manager of a running loop is given a goals job (a role job with no task), and its answer
// becomes tasks in triage. It does not ask again for nothing. Driven directly with a fixed clock, like the lead job.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { GOALS_JOBS, goalsDue, openGoalsJobs } from '../server/engine/goals-job.ts';
import { createJob } from '../server/engine/jobs.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { GOALS_SCHEMA } from '../server/engine/roles/goals.ts';
import type { ClaimedJob, FinishRequest, GoalsPayload, RolePayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const ok = (answer: unknown): FinishRequest => ({ result: { outcome: 'ok', answer } });
const newTask = (title: string, goal = 'g1') => ({ title, description: `Build it: ${title}.`, goal });
const EMPTY = ok({ new_tasks: [] });

/**
 * A running loop on one machine with a working product manager (runs when the queue runs low, may add tasks), one open goal
 * and an empty queue: its only task, N-1, is merged. `ready` leaves N-1 ready instead.
 */
function world(o: { ready?: boolean; engineersMax?: number; runs?: string; may?: string; working?: number; pm?: boolean; goal?: boolean } = {}) {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: o.engineersMax ?? 2 });
  s.db.prepare("UPDATE tasks SET title='Show the battery', stage=? WHERE id='N-1'").run(o.ready ? 'ready' : 'merged');
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  if (o.pm !== false) {
    s.db.prepare(`INSERT INTO people (id, project_id, template, name, instructions, may, provider_id, model_tier, effort, runs, working)
      VALUES ('pm1','p1','product-manager','Product manager','Prefer small tasks.',?,'v1','standard','medium',?,?)`)
      .run(o.may ?? 'tasks', o.runs ?? 'queue_low', o.working ?? 1);
  }
  const addGoal = (id: string, title: string, project: string | null = 'p1') =>
    s.db.prepare('INSERT INTO goals (id, project_id, rank, title, created_at) VALUES (?,?,?,?,?)').run(id, project, 1, title, c.now);
  if (o.goal !== false) addGoal('g1', 'Make the battery easy to read');
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  const due = () => goalsDue(s.db, 'p1', c.now);
  const goalsJobs = () => all<any>(s.db, `SELECT * FROM jobs WHERE ${GOALS_JOBS} ORDER BY created_at, rowid`);
  const result = (id: string) => JSON.parse(one<any>(s.db, 'SELECT result FROM jobs WHERE id=?', id).result);
  /** Every row an answer may write. */
  const written = () => JSON.stringify(['tasks', 'events', 'changes', 'phases'].map((table) => all(s.db, `SELECT * FROM ${table} ORDER BY 1, 2`)));
  return { s, c, ctx, m, claim, finish, due, goalsJobs, result, written, addGoal };
}
type W = ReturnType<typeof world>;
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };
const roleOf = (job: ClaimedJob) => (job.payload as { role_name?: string }).role_name;
const goalsOf = (job: ClaimedJob) => job.payload as unknown as GoalsPayload;

/** Claims the goals job and moves the clock to `since` after it was made. */
function asked(w: W, answer: FinishRequest): { id: string; at: (since: number) => void } {
  const job = must(w.claim());
  assert.equal(roleOf(job), 'goals');
  const made = w.goalsJobs().at(-1)!.created_at as number;
  w.c.tick(MINUTE);
  w.finish(job, answer);
  return { id: job.id, at: (since) => { w.c.now = made + since; } };
}

test('a claim hands the product manager of a running loop with an empty queue a job with no task, and a good answer makes tasks to sort', (t) => {
  const w = world(); t.after(w.s.close);
  w.addGoal('g-all', 'Keep it calm', null);
  const job = must(w.claim());
  const p = goalsOf(job);
  assert.equal(p.kind, 'role'); assert.equal(p.role_name, 'goals');
  assert.equal('task' in p, false, 'planning has no task');
  assert.equal(p.person_id, 'pm1');
  assert.deepEqual(p.schema, GOALS_SCHEMA);
  assert.match(p.prompt, /Make the battery easy to read/);
  assert.match(p.prompt, /Keep it calm/);
  assert.deepEqual(p.goals.map((g) => g.id).sort(), ['g-all', 'g1']);
  assert.deepEqual(p.role, { provider_kind: 'claude-code', model: 'model-standard', tier: 'standard', effort: 'medium' });
  assert.match(p.instructions ?? '', /Prefer small tasks\./);
  assert.ok(p.max_seconds > 0 && p.max_usd !== null && p.max_usd > 0);
  const [row] = w.goalsJobs();
  assert.equal(row.state, 'leased'); assert.equal(row.task_id, null); assert.equal(row.attempt_id, null); assert.equal(row.machine_id, w.m.machine_id);
  assert.equal(openGoalsJobs(w.s.db, 'p1'), 1);

  w.ctx.seen.length = 0;
  assert.deepEqual(w.finish(job, ok({ new_tasks: [newTask('Show a battery icon'), newTask('Warn when it is nearly empty', 'g-all')] })), { ok: true, ignored: false });
  const made = all<any>(w.s.db, "SELECT id, stage, source, goal_id FROM tasks WHERE id<>'N-1' ORDER BY seq");
  assert.deepEqual(made.map((x) => ({ ...x })), [
    { id: 'N-2', stage: 'triage', source: 'pm', goal_id: 'g1' },
    { id: 'N-3', stage: 'triage', source: 'pm', goal_id: 'g-all' },
  ]);
  assert.equal(w.result(job.id).tasks_made, 2);
  assert.equal(one<any>(w.s.db, "SELECT actor_id FROM events WHERE text_code='pm_goals_made'").actor_id, 'pm1');
  const topics = new Set(w.ctx.seen.map((x) => x.topic));
  assert.ok(topics.has('tasks') && topics.has('plan') && topics.has('events'), 'the open screens are told');
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 0, 'planning has no attempt');

  const next = must(w.claim());
  assert.equal(roleOf(next), 'pm', 'the new tasks are sorted next');
  assert.equal((next.payload as RolePayload).task.id, 'N-2');
});

test('a goal for every project is enough', (t) => {
  const w = world({ goal: false }); t.after(w.s.close);
  assert.equal(w.claim(), null);
  w.addGoal('g-all', 'Keep it calm', null);
  assert.equal(roleOf(must(w.claim())), 'goals');
});

test('no job without an open goal or a working product manager who may add tasks and runs on a schedule', (t) => {
  const cases: [string, Parameters<typeof world>[0]][] = [
    ['no goal', { goal: false }], ['no product manager', { pm: false }], ['resting', { working: 0 }], ['may only read', { may: 'read' }],
    ['runs when asked', { runs: 'on_ask' }], ['runs always', { runs: 'always' }],
  ];
  for (const [name, o] of cases) {
    const w = world(o); t.after(w.s.close);
    assert.equal(w.due(), false, name);
    assert.equal(w.claim(), null, name);
    assert.equal(w.goalsJobs().length, 0, name);
  }
  const done = world(); t.after(done.s.close);
  done.s.db.prepare("UPDATE goals SET state='done'").run();
  assert.equal(done.claim(), null, 'the only goal is done');
  const elsewhere = world({ goal: false }); t.after(elsewhere.s.close);
  elsewhere.s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','M','Other',0)").run();
  elsewhere.addGoal('g2', 'Another project', 'p2');
  assert.equal(elsewhere.claim(), null, 'the only goal is another project\'s');
});

test('no job while a task waits to be sorted or 3 tasks are ready, while the loop is stopped, or while one is open', (t) => {
  const triage = world(); t.after(triage.s.close);
  addTask(triage.s.db, 'N-2', 2, { stage: 'triage', title: 'Sort me', checks: [], files: [] });
  assert.equal(triage.due(), false);
  assert.equal(roleOf(must(triage.claim())), 'pm');
  assert.equal(triage.claim(), null, 'the task is still being sorted');
  assert.equal(triage.goalsJobs().length, 0);

  // Tasks the owner took are ready and count, but no machine starts them, so only the count decides.
  const full = world(); t.after(full.s.close);
  for (const n of [2, 3, 4]) addTask(full.s.db, `N-${n}`, n);
  full.s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE stage='ready'").run();
  assert.equal(full.due(), false, '3 tasks are ready');
  assert.equal(full.claim(), null);
  full.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-4'").run();
  assert.equal(full.due(), true, '2 are a low queue');
  assert.equal(roleOf(must(full.claim())), 'goals');

  const stopped = world(); t.after(stopped.s.close);
  stopped.s.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.equal(stopped.claim(), null, 'the loop is stopped');

  const open = world({ engineersMax: 3 }); t.after(open.s.close);
  must(open.claim());
  open.c.tick(30 * MINUTE);
  assert.equal(open.due(), false);
  assert.equal(open.claim(), null, 'one is open already, however long it takes');
  assert.equal(open.goalsJobs().length, 1);
});

test('no job while the provider is held by a usage limit or by the pace', (t) => {
  const held = world(); t.after(held.s.close);
  const reset = held.c.now + HOUR;
  const id = createJob(held.s.db, { kind: 'build', projectId: 'p1', machineId: held.m.machine_id, payload: { kind: 'build', role: { provider_kind: 'claude-code' } } }, held.c.now);
  held.s.db.prepare("UPDATE jobs SET state='done', ended_at=?, result=? WHERE id=?").run(held.c.now, JSON.stringify({ outcome: 'limit', limit: { window: 'five_hour', resets_at: reset, tech: 'limit' } }), id);
  assert.equal(held.claim(), null);
  held.c.now = reset;
  assert.equal(roleOf(must(held.claim())), 'goals');

  const paced = world(); t.after(paced.s.close);
  paced.s.db.prepare('UPDATE loops SET week_share=0').run();
  paced.s.db.prepare('INSERT INTO limit_samples (provider_id, "window", used_pct, resets_at, at) VALUES (?,?,?,?,?)').run('v1', 'week', 10, paced.c.now + 3 * 24 * HOUR, paced.c.now);
  assert.equal(paced.claim(), null);
  paced.s.db.prepare('UPDATE loops SET week_share=100').run();
  paced.s.db.prepare('UPDATE limit_samples SET used_pct=1').run();
  assert.equal(roleOf(must(paced.claim())), 'goals');
});

test('a sample project is never planned', (t) => {
  const w = world(); t.after(w.s.close);
  w.s.db.prepare("INSERT INTO settings (key, value) VALUES ('sample_data', ?)").run(JSON.stringify({ projects: ['p1'], machines: [], providers: [], live: 'p1' }));
  assert.equal(w.due(), false);
  assert.equal(w.claim(), null);
  assert.equal(w.goalsJobs().length, 0);
});

test('a ready task that can start is handed out before the planning', (t) => {
  const w = world({ ready: true }); t.after(w.s.close);
  assert.equal(w.due(), true, 'one ready task is a low queue');
  assert.equal(must(w.claim()).payload.kind, 'build');
  assert.equal(roleOf(must(w.claim())), 'goals');
});

const NOTHING: [string, FinishRequest][] = [
  ['an empty answer', EMPTY],
  ['only tasks that are left out', ok({ new_tasks: [newTask('Show the battery'), newTask('For a goal that is not there', 'nope')] })],
  ['a refused answer', ok({ new_tasks: 'all of them' })],
  ['no usable answer', { result: { outcome: 'error', detail: 'no data' } }],
];

test('after an answer that made no task nothing is asked for 23 hours, and it is asked again after 24', (t) => {
  for (const [name, answer] of NOTHING) {
    const w = world(); t.after(w.s.close);
    const run = asked(w, answer);
    assert.equal(w.result(run.id).tasks_made, 0, name);
    for (const since of [10 * MINUTE, HOUR, 23 * HOUR, 24 * HOUR - 1]) {
      run.at(since);
      assert.equal(w.claim(), null, `${name}: after ${since / MINUTE} minutes`);
    }
    run.at(24 * HOUR);
    assert.equal(roleOf(must(w.claim())), 'goals', name);
  }
});

const CHANGES: [string, (w: W) => void][] = [
  ['a goal is added', (w) => { w.addGoal('g3', 'A third goal'); }],
  ['a goal is renamed', (w) => { w.s.db.prepare("UPDATE goals SET title='Make the battery plain' WHERE id='g1'").run(); }],
  ['a goal is closed while another stays open', (w) => { w.s.db.prepare("UPDATE goals SET state='done' WHERE id='g2'").run(); }],
  ['a task is merged', (w) => { w.s.db.prepare("UPDATE tasks SET merged_at=? WHERE id='N-1'").run(w.c.now); }],
];

test('after an answer that made no task it is asked again, 10 minutes after the last run, when the goals change or a task is merged', (t) => {
  for (const [kind, answer] of [NOTHING[0]!, NOTHING[2]!]) {
    for (const [name, change] of CHANGES) {
      const w = world(); t.after(w.s.close);
      w.addGoal('g2', 'A second goal');
      const run = asked(w, answer);
      run.at(10 * MINUTE);
      w.s.db.prepare("UPDATE goals SET rank=9 WHERE id='g1'").run();
      assert.equal(w.claim(), null, `${kind}: a new order is no new question`);
      run.at(2 * MINUTE);
      change(w);
      run.at(10 * MINUTE - 1);
      assert.equal(w.claim(), null, `${kind}, ${name}: 10 minutes between two runs`);
      run.at(10 * MINUTE);
      assert.equal(roleOf(must(w.claim())), 'goals', `${kind}, ${name}`);
    }
  }
});

test('an answer that made tasks does not hold the next run back', (t) => {
  const w = world(); t.after(w.s.close);
  const run = asked(w, ok({ new_tasks: [newTask('Show a battery icon')] }));
  w.s.db.prepare("UPDATE tasks SET stage='merged', checks=? WHERE id='N-2'").run(JSON.stringify([{ cmd: 'true', expect: 'exit0' }]));
  run.at(10 * MINUTE);
  assert.equal(roleOf(must(w.claim())), 'goals');
});

test('a limit, a failure of the machine and a lost lease write no task and no event, and it is asked again later', (t) => {
  const cases: [string, FinishRequest | 'lost'][] = [
    ['limit', { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' }, detail: 'limit', answer: { new_tasks: [newTask('Never made')] } } }],
    ['env_failed', { result: { outcome: 'env_failed', detail: 'no disk', answer: { new_tasks: [newTask('Never made')] } } }],
    ['failed job', { error: 'the machine fell over' }],
    ['lost lease', 'lost'],
  ];
  for (const [name, body] of cases) {
    const w = world(); t.after(w.s.close);
    const job = must(w.claim());
    const made = w.goalsJobs()[0].created_at as number;
    const before = w.written();
    if (body === 'lost') {
      w.c.tick(w.ctx.leaseMs + MINUTE); expireLeases(w.ctx);
      assert.deepEqual(w.finish(job, ok({ new_tasks: [newTask('Too late')] })), { ok: true, ignored: true });
    } else w.finish(job, body);
    assert.equal(w.written(), before, name);
    assert.equal(openGoalsJobs(w.s.db, 'p1'), 0, name);
    // A limit with no reset time holds the provider for 15 minutes; the others wait for the 10 between two runs.
    w.c.now = made + (name === 'limit' ? 30 : 10) * MINUTE;
    assert.equal(roleOf(must(w.claim())), 'goals', name);
    assert.equal(w.goalsJobs().length, 2, name);
  }
});

test('an open goals job counts against "Engineers at most"', (t) => {
  const w = world({ engineersMax: 1 }); t.after(w.s.close);
  const job = must(w.claim());
  addTask(w.s.db, 'N-2', 2);
  assert.equal(w.claim(), null, 'the project allows one engineer, and the planning is one');
  const wait = one<any>(w.s.db, "SELECT * FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  assert.equal(wait.cause_code, 'waiting_slot');
  assert.match(wait.cause_tech, /1 of 1 busy/);
  w.finish(job, EMPTY);
  assert.equal(must(w.claim()).payload.kind, 'build');

  const busy = world({ engineersMax: 1 }); t.after(busy.s.close);
  addTask(busy.s.db, 'N-2', 2, { stage: 'building' });
  assert.equal(busy.claim(), null, 'no planning while every engineer is busy');
});

test('the cost of the run is stored under the product manager', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  storeEvents(w.ctx, w.m.machine_id, job.id, [{
    id: crypto.randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'model-standard', effort: 'medium', started_at: 1, ended_at: 2, cost_usd: 0.5, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  const run = one<any>(w.s.db, 'SELECT * FROM model_runs');
  assert.equal(run.person_id, 'pm1'); assert.equal(run.provider_id, 'v1'); assert.equal(run.cost_usd, 0.5); assert.equal(run.task_id, null);
});

test('a damaged result or payload of an earlier goals job does not stop a claim', (t) => {
  const good = JSON.stringify({ kind: 'role', role_name: 'goals', goals: [{ id: 'g1', title: 'Make the battery easy to read' }] });
  const rows: [string, string | null][] = [
    [good, 'null'], [good, '5'], [good, '"nothing"'], [good, '[0]'], [good, '{"tasks_made":"0"}'], [good, null],
    ['{"role_name":"goals"}', '{"tasks_made":0}'], ['{"role_name":"goals","goals":5}', '{"tasks_made":0}'], ['{"role_name":"goals","goals":[null]}', '{"tasks_made":0}'],
  ];
  for (const [payload, result] of rows) {
    const w = world(); t.after(w.s.close);
    w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, machine_id, payload, state, created_at, ended_at, result) VALUES ('old','role','p1',?,?,'done',?,?,?)")
      .run(w.m.machine_id, payload, w.c.now - 11 * MINUTE, w.c.now - 10 * MINUTE, result);
    assert.equal(roleOf(must(w.claim())), 'goals', `${payload} ${result}`);
  }
});
