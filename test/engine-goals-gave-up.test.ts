// A task in triage that the product manager has given up on does not stop new work being planned from the goals, until there
// are 3 of them. Given up for real: refused answers and failures of the computer through the claim and the finish.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { GOALS_JOBS, goalsDue } from '../server/engine/goals-job.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, FinishRequest, GoalsPayload, RolePayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
/** Longer than the 5 minutes after a failure of the computer. */
const REST = 5 * 60_000;
const TRIAGE_ANSWER = { decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.', checks: [], files: ['web/src/battery.tsx'] };
/** "Now" with nothing to test it by: an answer the product manager may not give. */
const REFUSED: FinishRequest = { result: { outcome: 'ok', answer: TRIAGE_ANSWER } };
const NEVER: FinishRequest = { result: { outcome: 'ok', answer: { ...TRIAGE_ANSWER, decision: 'never' } } };
const FAILED: FinishRequest = { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } };

/** A running loop with a working product manager, one open goal, and N-2 in triage beside the merged N-1. */
async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, instructions, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','Prefer small tasks.','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'Make the battery easy to read',?)").run(c.now);
  const add = (n: number, title: string) => addTask(s.db, `N-${n}`, n, { stage: 'triage', title, checks: [], files: [] });
  add(2, 'Show the charge in percent');
  c.tick(5000);

  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, body: FinishRequest) => finishWork(ctx, m.machine_id, job.id, body);
  /** Claims the triage job of `id`, finishes it with `body` and rests. */
  const round = (body: FinishRequest, id = 'N-2') => {
    const job = claim();
    assert.equal(sorting(job), id);
    finish(job!, body);
    c.tick(REST);
  };
  const giveUp = (body: FinishRequest = REFUSED, id = 'N-2') => { for (let i = 0; i < 3; i++) round(body, id); };
  const due = () => goalsDue(s.db, 'p1', c.now);
  const goalsJobs = () => one<{ n: number }>(s.db, `SELECT count(*) AS n FROM jobs WHERE ${GOALS_JOBS}`).n;
  return { ...s, c, claim, finish, round, giveUp, due, goalsJobs, add };
}

/** The task a claimed job sorts, or undefined when it is not a triage job. */
const sorting = (job: ClaimedJob | null) => (job?.payload as RolePayload | undefined)?.task?.id;

/** A goals job is due and is the next thing handed out. */
function planned(w: Awaited<ReturnType<typeof world>>): ClaimedJob {
  assert.equal(w.due(), true);
  const job = w.claim();
  assert.ok(job, 'a job was handed out');
  assert.equal((job.payload as unknown as GoalsPayload).role_name, 'goals');
  return job;
}

for (const [name, body] of [['3 refused answers', REFUSED], ['3 failures of the computer', FAILED]] as const) {
  test(`a task given up on after ${name} does not hold the planning back`, async (t) => {
    const w = await world(t);
    w.giveUp(body);
    planned(w);
  });
}

for (const [name, body] of [['refused answers', REFUSED], ['failures of the computer', FAILED]] as const) {
  test(`after 2 ${name} the task is still being tried, and the planning waits`, async (t) => {
    const w = await world(t);
    w.round(body);
    w.round(body);
    assert.equal(w.due(), false);
    assert.equal(sorting(w.claim()), 'N-2');
    assert.equal(w.goalsJobs(), 0);
  });
}

test('a task that waits for its next try or for a usage limit still holds the planning back', async (t) => {
  for (const body of [FAILED, { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' }, detail: 'limit' } }] as FinishRequest[]) {
    const w = await world(t);
    w.finish(w.claim()!, body);
    assert.equal(w.due(), false);
    assert.equal(w.claim(), null);
  }
});

test('a second task that is still to be sorted holds the planning back until it is sorted', async (t) => {
  const w = await world(t);
  w.add(3, 'Warn when it is nearly empty');
  w.giveUp();
  assert.equal(w.due(), false);
  w.round(NEVER, 'N-3');
  planned(w);
});

const TOUCHES: [string, (w: Awaited<ReturnType<typeof world>>) => Promise<void>][] = [
  ['a hint', async (w) => { assert.equal((await w.call('POST', '/api/tasks/N-2/hint', { text: 'Show it beside the icon.' })).status, 200); }],
  ['another change', async (w) => { w.db.prepare("UPDATE tasks SET title='Show the charge as a number', updated_at=? WHERE id='N-2'").run(w.c.now); }],
];

for (const [name, touch] of TOUCHES) {
  test(`after ${name} the given-up task is sorted first, and the planning waits for it again`, async (t) => {
    const w = await world(t);
    w.giveUp();
    assert.equal(w.due(), true);
    await touch(w);
    assert.equal(w.due(), false);
    w.round(NEVER);
    planned(w);
  });
}

test('with 3 given-up tasks nothing is planned, and once one of them is dropped it is', async (t) => {
  const w = await world(t);
  w.add(3, 'Warn when it is nearly empty');
  w.add(4, 'Show the time left');
  w.giveUp(REFUSED, 'N-2');
  w.giveUp(FAILED, 'N-3');
  w.giveUp(REFUSED, 'N-4');
  assert.equal(w.due(), false);
  assert.equal(w.claim(), null);
  assert.equal(w.goalsJobs(), 0);
  w.db.prepare("UPDATE tasks SET stage='dropped' WHERE id='N-3'").run();
  planned(w);
});

test('the planning is told of the given-up task, and proposing it again adds no second task', async (t) => {
  const w = await world(t);
  w.giveUp();
  const job = planned(w);
  assert.match((job.payload as unknown as GoalsPayload).prompt, /Show the charge in percent/);
  w.finish(job, { result: { outcome: 'ok', answer: { new_tasks: [{ title: 'Show the charge in percent', description: 'Build it.', goal: 'g1' }] } } });
  assert.deepEqual(all<{ id: string }>(w.db, 'SELECT id FROM tasks ORDER BY seq').map((x) => x.id), ['N-1', 'N-2']);
});

test('given-up tasks of another project change nothing', async (t) => {
  const w = await world(t);
  w.add(3, 'Warn when it is nearly empty');
  w.add(4, 'Show the time left');
  w.giveUp(REFUSED, 'N-2');
  w.giveUp(REFUSED, 'N-3');
  w.giveUp(REFUSED, 'N-4');
  w.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p2','D','Desk work',0)").run();
  w.db.prepare("UPDATE tasks SET project_id='p2' WHERE id IN ('N-2','N-3','N-4')").run();
  assert.equal(w.due(), true, 'its 3 do not hold this project back');
  w.add(5, 'Show a battery icon');
  assert.equal(w.due(), false, 'and do not let this project pass a task still to be sorted');
});
