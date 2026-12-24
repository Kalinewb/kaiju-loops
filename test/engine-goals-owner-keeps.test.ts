// A task in triage that the owner keeps is never sorted, so it must not stop new tasks being planned from the goals.
// One the product manager still has to sort does, and every other gate of the planning holds as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { GOALS_JOBS, goalsDue } from '../server/engine/goals-job.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, GoalsPayload } from '../shared/runner-api.ts';
import { addTask, all, clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
process.env.TZ = 'UTC';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
const KEPT = 'Play a sound when full';

/**
 * A running loop on one machine with a working product manager (runs when the queue runs low, may add tasks), one open goal
 * and an empty queue: N-1 is merged, and N-2 is an idea in triage that the owner keeps.
 */
function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { engineersMax: 2 });
  s.db.prepare("UPDATE tasks SET title='Show the battery', stage='merged' WHERE id='N-1'").run();
  s.db.prepare('UPDATE machines SET engineer_slots=3').run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('v1','claude-code','Claude Code',?,?)")
    .run(JSON.stringify([{ id: 'model-standard', tier: 'standard', label: 'S' }]), c.now);
  s.db.prepare(`INSERT INTO people (id, project_id, template, name, instructions, may, provider_id, model_tier, effort, runs, working)
    VALUES ('pm1','p1','product-manager','Product manager','','tasks','v1','standard','medium','queue_low',1)`).run();
  s.db.prepare("INSERT INTO goals (id, project_id, rank, title, created_at) VALUES ('g1','p1',1,'Make the battery easy to read',?)").run(c.now);
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: KEPT, checks: [], files: [] });
  s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE id='N-2'").run();
  c.tick(5000);
  const claim = () => claimWork(ctx, m.machine_id, SLOTS);
  const finish = (job: { id: string }, answer: unknown) => finishWork(ctx, m.machine_id, job.id, { result: { outcome: 'ok', answer } });
  const due = () => goalsDue(s.db, 'p1', c.now);
  const goalsJobs = () => all<{ result: string }>(s.db, `SELECT * FROM jobs WHERE ${GOALS_JOBS}`);
  return { s, claim, finish, due, goalsJobs };
}
const must = (job: ClaimedJob | null): ClaimedJob => { assert.ok(job, 'a job was handed out'); return job; };
const roleOf = (job: ClaimedJob) => (job.payload as { role_name?: string }).role_name;

test('a task in triage that the owner keeps does not hold the planning back', (t) => {
  const w = world(); t.after(w.s.close);
  assert.equal(w.due(), true);
  assert.equal(roleOf(must(w.claim())), 'goals');
  assert.equal(w.goalsJobs().length, 1);
});

test('a task the product manager still has to sort holds it back, also beside a kept one', (t) => {
  const w = world(); t.after(w.s.close);
  addTask(w.s.db, 'N-3', 3, { stage: 'triage', title: 'Sort me', checks: [], files: [] });
  assert.equal(w.due(), false);
  assert.equal(roleOf(must(w.claim())), 'pm');
  assert.equal(w.claim(), null);
  assert.equal(w.goalsJobs().length, 0);
});

test('a kept task that is handed back holds the planning until it is sorted', async (t) => {
  const w = world(); t.after(w.s.close);
  await w.s.login();
  assert.equal((await w.s.call('POST', '/api/tasks/N-2/assign', { to: 'auto' })).status, 200);
  assert.equal(w.due(), false);
  assert.equal(roleOf(must(w.claim())), 'pm');
  assert.equal(w.goalsJobs().length, 0);
  w.s.db.prepare("UPDATE tasks SET stage='held' WHERE id='N-2'").run();
  assert.equal(w.due(), true, 'sorted');
});

test('the planning is told of the kept task, and proposing it again adds nothing', (t) => {
  const w = world(); t.after(w.s.close);
  const job = must(w.claim());
  const { prompt } = job.payload as unknown as GoalsPayload;
  const data = JSON.parse(prompt.slice(prompt.indexOf('\n{') + 1)) as { unfinished_tasks: { title: string; stage: string }[] };
  assert.deepEqual(data.unfinished_tasks.map((x) => ({ ...x })), [{ title: KEPT, stage: 'triage' }]);
  w.finish(job, { new_tasks: [{ title: KEPT, description: 'A sound.', goal: 'g1' }] });
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks WHERE title=?', KEPT).length, 1);
  assert.equal(JSON.parse(w.goalsJobs()[0]!.result).tasks_made, 0);
});

test('with a kept task in triage, a stopped loop and a full queue still give no planning', (t) => {
  const stopped = world(); t.after(stopped.s.close);
  stopped.s.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.equal(stopped.claim(), null);
  assert.equal(stopped.goalsJobs().length, 0);

  // Tasks the owner took are ready and count, but no machine starts them, so only the count decides.
  const full = world(); t.after(full.s.close);
  for (const n of [3, 4, 5]) addTask(full.s.db, `N-${n}`, n);
  full.s.db.prepare("UPDATE tasks SET assignee_owner=1 WHERE stage='ready'").run();
  assert.equal(full.due(), false);
  assert.equal(full.claim(), null);
  assert.equal(full.goalsJobs().length, 0);
});
