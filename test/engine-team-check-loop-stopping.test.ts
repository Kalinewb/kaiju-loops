// A team's checking loop made, or reused, while Build is 'stopping': a check has nothing to finish, so it starts out
// 'stopped', with Build's finished reason when the date ended Build and otherwise as stopped by the owner.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { expireLeases } from '../server/engine/leases.ts';
import { personFromTemplate } from '../shared/presets.ts';
import { words } from '../shared/words.ts';
import { T0, addTask, clock, joinMachine, makeCtx, one, all, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const DAY = 24 * 60 * 60_000;

interface Row { state: string; code: string | null; tech: string | null; plain: string | null; by: string | null }

/** A project 'p1' with only its running Build loop: no people and no other loop, so every checking loop is made here. */
async function world(t: TestContext) {
  const s = setup({ app: { now: () => T0 } }); t.after(s.close);
  await s.login();
  const ctx = makeCtx(s.db, clock());
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=4, test_slots=4, last_seen_at=?").run(T0);
  seedProject(s.db, machine);
  s.db.prepare("DELETE FROM tasks WHERE id='N-1'").run();
  s.db.prepare("UPDATE projects SET setup_state='ready'").run();
  s.db.prepare("UPDATE loops SET goal='fast', finish_by=?, started_at=? WHERE id='p1'").run(T0 + DAY, T0 - 2 * DAY);
  assert.deepEqual(all<{ id: string }>(s.db, "SELECT id FROM loops WHERE project_id='p1'").map((l) => l.id), ['p1']);

  const post = async (path: string, body?: unknown, status = 200) => {
    const r = await s.call('POST', path, body);
    assert.equal(r.status, status, JSON.stringify(r.json));
    return r;
  };
  /** Adds somebody who only looks around and checks every change. Returns the id of the undo line. */
  const addAuditor = async () => {
    const { runs: _runs, runs_arg: _arg, ...body } = personFromTemplate('security-auditor');
    return (await post('/api/projects/p1/people', body, 201)).headers.get('x-change-id')!;
  };
  const row = (id: string) => ({ ...one<Row>(s.db,
    'SELECT state, state_reason_code AS code, state_reason_tech AS tech, state_reason_plain AS plain, state_reason_plain_by AS by FROM loops WHERE id=?', id) });
  const checks = () => all<{ id: string }>(s.db, "SELECT id FROM loops WHERE project_id='p1' AND job='check' AND of_team=1").map((l) => l.id);
  const openTask = () => {
    addTask(s.db, 'N-1', 1, { stage: 'building' });
    s.db.prepare("INSERT INTO attempts (id, task_id, n, loop_id, machine_id, started_at) VALUES ('a-1','N-1',1,'p1',?,1)").run(machine);
  };

  /** The owner stops Build while a task is open. */
  const stoppedByOwner = async () => {
    openTask();
    assert.equal((await post('/api/loops/p1/stop')).json.state, 'stopping');
    assert.equal(row('p1').code, 'loop_stopping');
  };
  /** Build's date comes while a task is open. */
  const finishedByDate = () => {
    s.db.prepare("UPDATE loops SET finish_by=? WHERE id='p1'").run(T0 - DAY);
    openTask();
    expireLeases(ctx);
    assert.deepEqual([row('p1').state, row('p1').code], ['stopping', 'loop_finished']);
  };
  /** A team checking loop for every change, made while Build ran and then left with nobody by Undo of the add. */
  const emptyCheck = async () => {
    await post(`/api/undo/${await addAuditor()}`);
    const [id] = checks();
    assert.equal(row(id).state, 'running');
    assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM people').n, 0);
    return id;
  };
  return { ...s, post, addAuditor, row, checks, stoppedByOwner, finishedByDate, emptyCheck };
}

const owner = (() => {
  const w = words('loop_stopped_owner');
  return { state: 'stopped', code: w.code, tech: w.tech, plain: w.plain, by: 'template' };
})();

test('(1) a checking loop made while the owner is stopping Build is stopped by the owner', async (t) => {
  const w = await world(t);
  await w.stoppedByOwner();
  const build = w.row('p1');
  await w.addAuditor();
  const made = w.checks();
  assert.equal(made.length, 1);
  assert.deepEqual(w.row(made[0]), owner);
  assert.deepEqual(w.row('p1'), build, 'Build is still stopping, unchanged');
});

test('(2) a checking loop made while Build is finishing on its date is stopped and finished, in Build\'s words', async (t) => {
  const w = await world(t);
  w.finishedByDate();
  const build = w.row('p1');
  assert.ok(build.tech && build.plain);
  await w.addAuditor();
  const made = w.checks();
  assert.equal(made.length, 1);
  assert.deepEqual(w.row(made[0]), { ...build, state: 'stopped' });
  assert.deepEqual(w.row('p1'), build, 'Build is still stopping, unchanged');
});

test('(3) an empty checking loop reused while the owner is stopping Build is stopped by the owner', async (t) => {
  const w = await world(t);
  const id = await w.emptyCheck();
  await w.stoppedByOwner();
  assert.equal(w.row(id).state, 'running', 'Stop of Build left the empty loop as it was');
  const build = w.row('p1');
  await w.addAuditor();
  assert.deepEqual(w.checks(), [id], 'no second loop');
  assert.deepEqual(w.row(id), owner);
  assert.deepEqual(w.row('p1'), build, 'Build is still stopping, unchanged');
});

test('(3) an empty checking loop reused while Build is finishing on its date is stopped and finished', async (t) => {
  const w = await world(t);
  const id = await w.emptyCheck();
  // Paused first, so the date leaves it alone and only the reuse can give it Build's reason.
  await w.post(`/api/project-loops/${id}/stop`);
  w.finishedByDate();
  assert.equal(w.row(id).code, 'loop_stopped_owner');
  const build = w.row('p1');
  await w.addAuditor();
  assert.deepEqual(w.checks(), [id], 'no second loop');
  assert.deepEqual(w.row(id), { ...build, state: 'stopped' });
  assert.deepEqual(w.row('p1'), build, 'Build is still stopping, unchanged');
});
