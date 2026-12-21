// GET /api/now lists the tasks the owner stopped (held with the cause 'held_stopped'), the one stopped first first, and
// leaves the field out when there are none. Through the real app and the real stop, start and undo routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import { addTask, clock, joinMachine, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

async function world(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id, { files: ['one'] });
  clock();
  const now = async () => (await s.call('GET', `/api/now?since=${T0}`)).json;
  return { ...s, now };
}

test('a stopped task is listed with its title, project and both wordings, and is no longer a card', async (t) => {
  const w = await world(t);
  assert.ok((await w.now()).cards.some((c: any) => c.id === 'N-1'));
  assert.equal((await w.call('POST', '/api/tasks/N-1/stop')).status, 200);
  const a = await w.now();
  assert.equal(a.stopped.length, 1);
  assert.equal(a.stopped[0].id, 'N-1'); assert.equal(a.stopped[0].title, 'Task N-1'); assert.equal(a.stopped[0].projectName, 'Notch');
  assert.equal(a.stopped[0].status.plain, words('held_stopped').plain);
  assert.notEqual(a.stopped[0].status.tech, a.stopped[0].status.plain);
  assert.ok(a.stopped[0].status.tech.trim());
  assert.ok(!a.cards.some((c: any) => c.id === 'N-1'), 'not on the board');
});

test('a task held for a question is not listed', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-2', 2, { stage: 'held' });
  w.db.prepare("INSERT INTO phases (id, task_id, project_id, phase, cause_code, cause_tech, cause_plain, cause_plain_by, started_at) VALUES ('ph1','N-2','p1','held','held','held: asked','On hold until you answer.','template',?)").run(T0);
  const a = await w.now();
  assert.equal('stopped' in a, false);
});

test('of two stopped tasks the one stopped first comes first', async (t) => {
  const w = await world(t);
  addTask(w.db, 'N-2', 2);
  await w.call('POST', '/api/tasks/N-1/stop'); await w.call('POST', '/api/tasks/N-2/stop');
  w.db.prepare("UPDATE tasks SET stage_since=? WHERE id='N-1'").run(T0 + 2000);
  w.db.prepare("UPDATE tasks SET stage_since=? WHERE id='N-2'").run(T0 + 1000);
  assert.deepEqual((await w.now()).stopped.map((x: any) => x.id), ['N-2', 'N-1']);
});

test('Start brings it back to the board; Undo of a Stop takes it off the list; no stopped task means no key', async (t) => {
  const w = await world(t);
  assert.equal('stopped' in (await w.now()), false);
  await w.call('POST', '/api/tasks/N-1/stop');
  assert.equal((await w.call('POST', '/api/tasks/N-1/start')).status, 200);
  let a = await w.now();
  assert.ok(a.cards.some((c: any) => c.id === 'N-1')); assert.equal('stopped' in a, false);
  const stopped = await w.call('POST', '/api/tasks/N-1/stop');
  assert.equal((await w.now()).stopped.length, 1);
  assert.equal((await w.call('POST', `/api/undo/${stopped.json.changeId}`)).status, 200);
  a = await w.now();
  assert.equal('stopped' in a, false); assert.ok(a.cards.some((c: any) => c.id === 'N-1'));
});
