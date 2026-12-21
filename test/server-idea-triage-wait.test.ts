// A new idea's task waits in triage for the product manager, and that wait has a recorded cause in both wordings:
// the Ask box lists it, Undo leaves no phase behind, and taking the task for the job ends the wait.
import test from 'node:test';
import assert from 'node:assert/strict';
import { undo } from '../server/changes.ts';
import { claimWork } from '../server/engine/claim.ts';
import { WAIT_CODES, words } from '../shared/words.ts';
import { all, clock, joinMachine, makeCtx, one, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const PLAIN = 'Waiting for the product manager to shape it. It joins the queue once it has its checks.';

async function world() {
  const s = setup(); const c = clock(); const ctx = makeCtx(s.db, c);
  const m = joinMachine(s.db);
  seedProject(s.db, m.machine_id);
  s.db.prepare("UPDATE tasks SET stage='merged' WHERE id='N-1'").run();
  s.db.prepare("INSERT INTO ideas (id, project_id, text, created_at) VALUES ('i1','p1','Show the battery',?)").run(T0);
  await s.login();
  const shape = () => s.call('POST', '/api/ideas/i1/shape', {});
  const open = () => all<any>(s.db, "SELECT * FROM phases WHERE task_id='N-2' AND ended_at IS NULL");
  const ask = async () => { const r = (await s.call('GET', '/api/ask?q=waiting&since=0')); assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json; };
  return { s, c, ctx, m, shape, open, ask };
}

test('shaping an idea opens one waiting phase with its cause in both wordings', async (t) => {
  const w = await world(); t.after(w.s.close);
  const res = await w.shape();
  assert.equal(res.status, 200);
  const open = w.open();
  assert.equal(open.length, 1);
  assert.equal(open[0].cause_code, 'waiting_pm');
  assert.equal(open[0].cause_tech, 'waiting for the product manager to shape it');
  assert.equal(open[0].cause_plain, PLAIN);
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-2'").length, 1);
});

test('Ask lists the task under the plain cause while the loop runs, and under the loop reason when it is stopped', async (t) => {
  const w = await world(); t.after(w.s.close);
  await w.shape();
  const running = await w.ask();
  const group = running.groups.find((g: any) => g.tasks.some((x: any) => x.id === 'N-2'));
  assert.ok(group, 'the new task is in the answer');
  assert.equal(group.text.plain, PLAIN);
  assert.equal(group.text.tech, 'waiting for the product manager to shape it');
  w.s.db.prepare("UPDATE loops SET state='stopped', state_reason_code='loop_stopped_owner', state_reason_tech='stopped by the owner', state_reason_plain='Stopped by you. Start it when you want it to go on.' WHERE project_id='p1'").run();
  const stopped = await w.ask();
  const g2 = stopped.groups.find((g: any) => g.tasks.some((x: any) => x.id === 'N-2'));
  assert.ok(g2, 'still listed with the loop stopped');
  assert.equal(g2.text.plain, 'Stopped by you. Start it when you want it to go on.');
});

test('taking the task for the product manager ends the wait', async (t) => {
  const w = await world(); t.after(w.s.close);
  await w.shape();
  w.c.tick(5000);
  const job = claimWork(w.ctx, w.m.machine_id, { free_engineer_slots: 1, free_test_slots: 1 });
  assert.ok(job, 'a triage job was handed out');
  assert.equal(one<any>(w.s.db, "SELECT task_id FROM jobs WHERE kind='role'").task_id, 'N-2');
  assert.deepEqual(w.open(), []);
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-2' AND ended_at IS NOT NULL").length, 1);
});

test('Undo of the shaping leaves no phase behind, and doing it again waits again', async (t) => {
  const w = await world(); t.after(w.s.close);
  const res = await w.shape();
  const back = undo(w.s.db, res.json.changeId);
  assert.equal(all(w.s.db, "SELECT 1 FROM tasks WHERE id='N-2'").length, 0);
  assert.equal(all(w.s.db, "SELECT 1 FROM phases WHERE task_id='N-2'").length, 0);
  undo(w.s.db, back.changeId);
  assert.equal(w.open().length, 1);
  assert.equal(w.open()[0].cause_code, 'waiting_pm');
});

test('waiting_pm is a wait code with both wordings', () => {
  assert.ok((WAIT_CODES as readonly string[]).includes('waiting_pm'));
  const x = words('waiting_pm');
  assert.equal(x.tech, 'waiting for the product manager to shape it');
  assert.equal(x.plain, PLAIN);
});
