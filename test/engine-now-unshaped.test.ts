// GET /api/now lists the tasks in triage that the product manager has stopped trying to shape, the longest wait first, and
// leaves the field out when there are none. Through the real app, with real refused answers and failures of the computer.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { FinishRequest } from '../shared/runner-api.ts';
import { addTask, clock, joinMachine, makeCtx, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SLOTS = { free_engineer_slots: 1, free_test_slots: 1 };
/** Longer than the 5 minutes after a failure of the machine. */
const REST = 5 * 60_000;
/** "Now" with nothing to test it by: an answer the product manager may not give. */
const REFUSED: FinishRequest = { result: { outcome: 'ok', answer: {
  decision: 'now', size: 'M', risk: 'medium', priority: 'high', priority_reason: 'It serves the first goal.', checks: [], files: ['web/src/battery.tsx'],
} } };
const FAILED: FinishRequest = { result: { outcome: 'env_failed', detail: 'No provider is set for this work.' } };

async function world(t: TestContext) {
  const c = clock();
  const s = setup({ app: { now: () => c.now } });
  t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  addTask(s.db, 'N-2', 2, { stage: 'triage', title: 'Show the battery', checks: [], files: [] });
  c.tick(5000);
  const ctx = makeCtx(s.db, c);
  /** Claims the one triage job, finishes it with `body` and rests. */
  const round = (body: FinishRequest) => {
    const job = claimWork(ctx, m.machine_id, SLOTS);
    assert.ok(job && job.payload.kind === 'role', 'a triage job was handed out');
    finishWork(ctx, m.machine_id, job.id, body);
    c.tick(REST);
  };
  const giveUp = (body: FinishRequest = REFUSED) => { for (let i = 0; i < 3; i++) round(body); };
  const now = async (query = '') => (await s.call('GET', `/api/now?since=0${query}`)).json;
  const listed = async (query = '') => ((await now(query)).unshaped ?? []).map((x: any) => x.id);
  const cause = (id = 'N-2') => one<any>(s.db, 'SELECT cause_code, cause_tech, cause_plain FROM phases WHERE task_id=? AND ended_at IS NULL', id);
  return { ...s, c, m, round, giveUp, now, listed, cause };
}

for (const [name, body, code] of [['refused answer', REFUSED, 'triage_stopped'], ['failure of the computer', FAILED, 'triage_machine_stopped']] as const) {
  test(`after the last ${name} the task is listed with its recorded words, and not before`, async (t) => {
    const w = await world(t);
    for (let i = 0; i < 2; i++) {
      w.round(body);
      assert.equal('unshaped' in (await w.now()), false);
    }
    w.round(body);
    const recorded = w.cause();
    assert.equal(recorded.cause_code, code);
    assert.deepEqual((await w.now()).unshaped, [{ id: 'N-2', title: 'Show the battery', projectName: 'Notch', status: { tech: recorded.cause_tech, plain: recorded.cause_plain } }]);
  });
}

test('it is listed while other tasks are built, while the loop is stopped and while the computer is asleep', async (t) => {
  const w = await world(t);
  w.giveUp();
  addTask(w.db, 'N-3', 3, { stage: 'building' });
  assert.deepEqual(await w.listed(), ['N-2']);
  w.db.prepare("UPDATE loops SET state='stopped'").run();
  assert.deepEqual(await w.listed(), ['N-2']);
  w.db.prepare("UPDATE machines SET state='asleep', last_seen_at=?").run(w.c.now);
  assert.deepEqual(await w.listed(), ['N-2']);
});

test('after a hint it is gone', async (t) => {
  const w = await world(t);
  w.giveUp();
  assert.deepEqual(await w.listed(), ['N-2']);
  assert.equal((await w.call('POST', '/api/tasks/N-2/hint', { text: 'Show it in percent.' })).status, 200);
  assert.equal('unshaped' in (await w.now()), false);
});

test('a task the owner keeps, a dropped one and one with an ordinary wait are not listed', async (t) => {
  for (const sql of [
    "UPDATE tasks SET assignee_owner=1 WHERE id='N-2'",
    "UPDATE tasks SET stage='dropped' WHERE id='N-2'",
    "UPDATE phases SET cause_code='waiting_triage' WHERE task_id='N-2' AND ended_at IS NULL",
  ]) {
    const w = await world(t);
    w.giveUp();
    assert.deepEqual(await w.listed(), ['N-2']);
    w.db.prepare(sql).run();
    assert.deepEqual(await w.listed(), [], sql);
  }
});

test('the longest wait comes first, and a chosen project shows only its own', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-3', 3, { stage: 'triage', title: 'Another idea', checks: [], files: [] });
  // The older task in triage is given out first: N-3 gives up first, and so has waited longer than N-2.
  w.db.prepare("UPDATE tasks SET created_at=created_at-1 WHERE id='N-3'").run();
  w.giveUp();
  w.giveUp();
  assert.deepEqual(await w.listed(), ['N-3', 'N-2']);

  w.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('p2','D','Desk work',?,0)").run(w.m.machine_id);
  w.db.prepare("UPDATE tasks SET project_id='p2' WHERE id='N-3'").run();
  w.db.prepare("UPDATE phases SET project_id='p2' WHERE task_id='N-3'").run();
  assert.deepEqual(await w.listed('&project=p2'), ['N-3']);
  assert.deepEqual(await w.listed('&project=p1'), ['N-2']);
});

test('without such a task the field is not in the answer, and reading writes nothing', async (t) => {
  const w = await world(t);
  assert.equal('unshaped' in (await w.now()), false);
  w.giveUp();
  // The first read may do what any signed-in request does; the second is counted.
  await w.now();
  const changes = () => one<{ n: number }>(w.db, 'SELECT total_changes() AS n').n;
  const before = changes();
  assert.deepEqual(await w.listed(), ['N-2']);
  assert.equal(changes(), before);
});
