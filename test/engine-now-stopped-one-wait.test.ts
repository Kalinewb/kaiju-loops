// A stopped task is listed on Now only when its Start can work: exactly one open wait. The list and POST /api/tasks/:id/start agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clock, joinMachine, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

test('a second open wait takes the task off the stopped list, and Start refuses it too', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { files: ['one'] });
  clock();
  const stopped = async () => ((await s.call('GET', `/api/now?since=${T0}`)).json.stopped ?? []).map((x: any) => x.id);

  assert.equal((await s.call('POST', '/api/tasks/N-1/stop')).status, 200);
  assert.deepEqual(await stopped(), ['N-1']);

  s.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('extra1','N-1','p1','held','held','held: extra','Waiting for something else.','template',?)").run(T0 - 1000);
  assert.deepEqual(await stopped(), []);
  assert.equal((await s.call('POST', '/api/tasks/N-1/start')).status, 409);

  s.db.prepare("UPDATE phases SET ended_at=? WHERE id='extra1'").run(T0);
  assert.deepEqual(await stopped(), ['N-1']);
  assert.equal((await s.call('POST', '/api/tasks/N-1/start')).status, 200);
});
