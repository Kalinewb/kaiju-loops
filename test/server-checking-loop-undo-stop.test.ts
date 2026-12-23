// A loop made a checking loop between its second Stop and the Undo of it: a checking loop finishes no tasks and the engine
// never settles it, so the Undo leaves it 'stopped' instead of putting 'stopping' back.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { applyEvent, inTransaction } from '../server/engine/apply.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { words } from '../shared/words.ts';
import { clock, joinMachine, makeCtx, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

type State = { state: string; code: string; tech: string; plain: string; by: string };

/** A project with a running maintenance loop that has one started task. */
async function world(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = makeCtx(s.db, clock());
  const machine = joinMachine(s.db);
  const project = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: machine.machine_id });
  const p = project.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${p}/finish`)).status, 200);
  const add = async (body: Record<string, unknown>) => {
    const r = await s.call('POST', `/api/projects/${p}/loops`, body);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.id as string;
  };
  const id = await add({ name: 'Look after', job: 'maintain' });
  const start = () => s.call('POST', `/api/project-loops/${id}/start`);
  const stop = () => s.call('POST', `/api/project-loops/${id}/stop`);
  assert.equal((await start()).status, 200);
  s.db.prepare(`INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, created_at, updated_at) VALUES ('T-1',?,1,'T','building',1,'["x"]',1,1)`).run(p);
  s.db.prepare("INSERT INTO attempts (id, task_id, n, loop_id, machine_id, started_at) VALUES ('a-1','T-1',1,?,?,1)").run(id, machine.machine_id);

  const stored = (loop = id) => ({ ...one<State>(s.db,
    'SELECT state, state_reason_code AS code, state_reason_tech AS tech, state_reason_plain AS plain, state_reason_plain_by AS by FROM loops WHERE id=?', loop) });
  const endTask = () => assert.ok(inTransaction(ctx, (ob) => applyEvent(ctx, ob, 'T-1', { type: 'job_failed', error: 'x' })));
  const taskStage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='T-1'").stage;
  const toCheck = async () => {
    const r = await s.call('PATCH', `/api/project-loops/${id}`, { job: 'check', wakes: 'daily' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  /** Stop, then Stop again; returns the undo line of the second. */
  const stopTwice = async () => {
    assert.equal((await stop()).json.state, 'stopping');
    const second = await stop();
    assert.equal(second.json.state, 'stopped');
    return second.headers.get('x-change-id')!;
  };
  const undo = async (line: string) => {
    const r = await s.call('POST', `/api/undo/${line}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const listed = async () => (await s.call('GET', `/api/projects/${p}/loops`)).json.loops.find((l: { id: string }) => l.id === id);
  return { ...s, id, add, start, stored, endTask, taskStage, toCheck, stopTwice, undo, listed };
}

const stoppedByOwner = (() => {
  const w = words('loop_stopped_owner');
  return { state: 'stopped', code: w.code, tech: w.tech, plain: w.plain, by: 'template' };
})();

test('Undo of the second Stop on a loop that checks now stops it, whether or not its task has ended, and it can be started', async (t) => {
  for (const ended of [false, true]) {
    const w = await world(t);
    const line = await w.stopTwice();
    await w.toCheck();
    if (ended) w.endTask();
    await w.undo(line);
    assert.deepEqual(w.stored(), stoppedByOwner, `task ended: ${ended}`);
    const shown = await w.listed();
    assert.equal(shown.state, 'stopped');
    assert.deepEqual(shown.reason, words('loop_stopped_owner'));

    // The task of the earlier job goes on to its end, and that leaves the loop as it is.
    if (!ended) {
      assert.equal(w.taskStage(), 'building');
      w.endTask();
      assert.deepEqual(w.stored(), stoppedByOwner);
    }
    const started = await w.start();
    assert.equal(started.json.state, 'running', JSON.stringify(started.json));
  }
});

test('a loop that had finished keeps that reason when the Undo stops it', async (t) => {
  const w = await world(t);
  const finished = words('loop_finished', { finishBy: '1 May' });
  assert.equal((await w.call('POST', `/api/project-loops/${w.id}/stop`)).json.state, 'stopping');
  // As the engine leaves a loop whose Finish-by date came while a task was started.
  w.db.prepare('UPDATE loops SET state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE id=?').run(finished.code, finished.tech, finished.plain, w.id);
  const second = await w.call('POST', `/api/project-loops/${w.id}/stop`);
  await w.toCheck();
  await w.undo(second.headers.get('x-change-id')!);
  assert.deepEqual(w.stored(), { state: 'stopped', code: finished.code, tech: finished.tech, plain: finished.plain, by: 'template' });
});

test('without the change of job the Undo gives stopping while the task is open, and stopped when it ends', async (t) => {
  const w = await world(t);
  await w.undo(await w.stopTwice());
  assert.equal(w.stored().state, 'stopping');
  assert.equal(w.stored().code, 'loop_stopping');
  w.endTask();
  assert.deepEqual(w.stored(), stoppedByOwner);
});

test('another checking loop at stopping in the same project is not touched', async (t) => {
  const w = await world(t);
  const other = await w.add({ name: 'Audit', job: 'check', wakes: 'daily' });
  const s = words('loop_stopping');
  w.db.prepare("UPDATE loops SET state='stopping', state_reason_code=?, state_reason_tech=?, state_reason_plain=? WHERE id=?").run(s.code, s.tech, s.plain, other);
  const before = w.stored(other);
  const line = await w.stopTwice();
  await w.toCheck();
  await w.undo(line);
  assert.equal(w.stored().state, 'stopped');
  assert.deepEqual(w.stored(other), before);
});
