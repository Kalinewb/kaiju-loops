// Taking back a round of the start talk (server/routes/project-start.ts): only while it still waits. The job never ran, so
// it goes and the talk stands as before; a round a machine has taken stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { START_TALK_STOP_REFUSAL_CODES, words } from '../shared/words.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const ASKS: JobResult = { outcome: 'ok', answer: { questions: ['Who uses it?'], summary: null } };

async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const path = `/api/projects/${id}/start-talk`;
  const send = (body: unknown) => s.call('POST', path, body);
  const view = async () => (await s.call('GET', path)).json;
  const jobs = () => all(s.db, 'SELECT * FROM jobs ORDER BY rowid').map((j) => ({ ...j }));
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (jobId: string, result: JobResult) => finishWork(ctx, machineId, jobId, { result });
  return { s, send, view, jobs, claim, finish };
}

function assertRefused(r: Reply, status: number, code: string) {
  const w = words(code as never);
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.deepEqual([r.json.code, r.json.tech, r.json.error], [code, w.tech, w.plain]);
  assert.notEqual(r.json.tech, r.json.error);
}

test('a first idea taken back leaves no talk and no job, and the same idea can be sent again', async (t) => {
  const w = await world(t);
  const none = await w.view();
  await w.send({ idea: IDEA });
  const r = await w.send({ stop: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json, none);
  assert.deepEqual(await w.view(), none);
  assert.deepEqual(w.jobs(), []);

  const again = await w.send({ idea: IDEA });
  assert.equal(again.status, 200);
  assert.equal(again.json.state, 'waiting');
  assert.equal(w.jobs().length, 1);
});

test('a second round taken back leaves the first round as it was', async (t) => {
  const w = await world(t);
  await w.send({ idea: IDEA });
  w.finish(w.claim().id, ASKS);
  const before = [await w.view(), w.jobs()];
  assert.equal((await w.send({ answers: ['Me.'] })).status, 200);
  const r = await w.send({ stop: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json, before[0]);
  assert.deepEqual([await w.view(), w.jobs()], before);
});

test('only a waiting round can be taken back', async (t) => {
  const w = await world(t);
  const refused = async () => {
    const before = w.jobs();
    assertRefused(await w.send({ stop: true }), 409, START_TALK_STOP_REFUSAL_CODES[0]);
    assert.deepEqual(w.jobs(), before);
  };
  await refused(); // no talk yet
  await w.send({ idea: IDEA });
  const job = w.claim();
  await refused(); // a computer has it
  assert.equal((await w.view()).state, 'thinking');
  w.finish(job.id, ASKS);
  await refused(); // answered
});

test('stop together with another field, or not true, is refused and the round stays', async (t) => {
  const w = await world(t);
  await w.send({ idea: IDEA });
  const before = w.jobs();
  for (const body of [{ stop: true, idea: IDEA }, { stop: true, again: true }, { stop: true, answers: [] }, { stop: false }]) {
    assertRefused(await w.send(body), 400, 'start_talk_bad_request');
  }
  assert.deepEqual(w.jobs(), before);
});
