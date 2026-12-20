// The question routes on the real app: a held task's question is listed, "Try again" releases the task, and Undo through
// /api/undo holds it again with its question open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { joinMachine, one, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

test('on the real app a held task is listed, "Try again" makes it ready, and Undo puts both back', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const machine = joinMachine(s.db);
  seedProject(s.db, machine.machine_id, { maxAttempts: 1 });
  const job = claimWork(s.app.engine, machine.machine_id, { free_engineer_slots: 1, free_test_slots: 1 })!;
  finishWork(s.app.engine, machine.machine_id, job.id, { result: { outcome: 'no_change', files_changed: [] } });

  const listed = async () => (await s.call('GET', '/api/questions')).json.questions;
  const stage = () => one<{ stage: string }>(s.db, "SELECT stage FROM tasks WHERE id='N-1'").stage;
  assert.equal(stage(), 'held');
  const [question] = await listed();
  assert.equal(question.taskId, 'N-1');
  assert.deepEqual(question.choices.map((c: { label: string }) => c.label), ['Try again', 'Drop this task']);

  const answered = await s.call('POST', `/api/questions/${question.id}/answer`, { choice: 'Try again' });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.equal(stage(), 'ready');
  assert.deepEqual(await listed(), []);

  const undone = await s.call('POST', `/api/undo/${answered.json.changeId}`, {});
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(stage(), 'held');
  assert.deepEqual((await listed()).map((q: { id: string }) => q.id), [question.id]);
});
