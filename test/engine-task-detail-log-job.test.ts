// GET /api/tasks/:id names `logJob`, the newest job of the task, so the card can open its log.
import test from 'node:test';
import assert from 'node:assert/strict';
import { T0, addTask, joinMachine, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup({ app: { now: () => T0 + 30 * 60_000 } }); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  const job = (id: string, taskId: string | null, createdAt: number) =>
    s.db.prepare("INSERT INTO jobs (id, kind, task_id, project_id, machine_id, payload, state, created_at) VALUES (?,'checks',?,'p1',?,'{\"kind\":\"checks\"}','done',?)")
      .run(id, taskId, m.machine_id, createdAt);
  return { ...s, job };
}

test('a task with no job has no logJob key', async (t) => {
  const s = await server(t);
  const r = await s.call('GET', '/api/tasks/N-1');
  assert.equal(r.status, 200);
  assert.equal('logJob' in r.json, false);
});

test('logJob is the newest job by time, not by insertion order', async (t) => {
  const s = await server(t);
  // The newest one is inserted first, so it has the lowest rowid.
  s.job('jNew', 'N-1', T0 + 3000);
  s.job('jOld', 'N-1', T0 + 1000);
  s.job('jMid', 'N-1', T0 + 2000);
  const r = await s.call('GET', '/api/tasks/N-1');
  assert.equal(r.json.logJob, 'jNew');
});

test("a job of another task never shows up", async (t) => {
  const s = await server(t);
  addTask(s.db, 'N-2', 2);
  s.job('jMine', 'N-1', T0 + 1000);
  s.job('jOther', 'N-2', T0 + 9000);
  assert.equal((await s.call('GET', '/api/tasks/N-1')).json.logJob, 'jMine');
  assert.equal((await s.call('GET', '/api/tasks/N-2')).json.logJob, 'jOther');
  s.db.prepare("DELETE FROM jobs WHERE id='jMine'").run();
  assert.equal('logJob' in (await s.call('GET', '/api/tasks/N-1')).json, false);
});

test('the job it names answers 200 on its log', async (t) => {
  const s = await server(t);
  s.job('j1', 'N-1', T0 + 1000);
  const id = (await s.call('GET', '/api/tasks/N-1')).json.logJob;
  const log = await s.call('GET', `/api/jobs/${id}/log`);
  assert.equal(log.status, 200);
});
