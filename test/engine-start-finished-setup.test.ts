// Finishing the setup stops a round of the start talk that no machine has taken yet: nothing is spent on a project that is
// already set up, and Undo of the finish brings the round back. A first message that is refused says nothing was spent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const ASKS: JobResult = { outcome: 'ok', answer: { questions: ['Who uses it?'], summary: null } };

/** A logged-in owner, a ready machine with a working AI provider, and draft projects made through the app. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const join = (name: string) => {
    const id = joinMachine(s.db, name).machine_id;
    s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(id);
    s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(id);
    return id;
  };
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  const machineId = join('Laptop');
  /** A draft with what finishing needs. */
  const draft = async (name: string) => {
    const id = (await s.call('POST', '/api/projects', {})).json.id as string;
    const r = await s.call('PATCH', `/api/projects/${id}`, { repo_url: 'https://github.com/someone/thing', name });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return id;
  };
  const send = async (id: string) => {
    const r = await s.call('POST', `/api/projects/${id}/start-talk`, { idea: IDEA });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const view = async (id: string) => (await s.call('GET', `/api/projects/${id}/start-talk`)).json;
  /** Finishes the setup through the app; gives the id its Undo needs. */
  const finishSetup = async (id: string) => {
    const r = await s.call('POST', `/api/projects/${id}/finish`, {});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.headers.get('x-change-id')!;
  };
  const claim = (machine = machineId) => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const jobs = () => all<{ id: string; project_id: string; state: string; machine_id: string }>(s.db, 'SELECT id, project_id, state, machine_id FROM jobs ORDER BY rowid').map((j) => ({ ...j }));
  return { s, ctx, machineId, join, draft, send, view, finishSetup, claim, jobs };
}

test('a queued round of a finished project is not handed out and costs nothing', async (t) => {
  const w = await world(t);
  const id = await w.draft('Recipe box');
  await w.send(id);
  const queued = w.jobs();
  await w.finishSetup(id);
  assert.equal(w.claim(), null);
  assert.equal(all(w.s.db, 'SELECT 1 FROM model_runs').length, 0);
  assert.deepEqual(w.jobs(), queued);
  assert.equal(queued[0].state, 'queued');
});

test('after Undo of the finish the same round is handed out and its answer shows', async (t) => {
  const w = await world(t);
  const id = await w.draft('Recipe box');
  await w.send(id);
  const jobId = w.jobs()[0].id;
  const change = await w.finishSetup(id);
  assert.equal(w.claim(), null);
  assert.equal((await w.s.call('POST', `/api/undo/${change}`, {})).status, 200);
  const job = w.claim()!;
  assert.equal(job.id, jobId);
  finishWork(w.ctx, w.machineId, job.id, { result: ASKS });
  const talk = await w.view(id);
  assert.equal(talk.state, 'questions');
  assert.deepEqual(talk.questions, ['Who uses it?']);
});

test('another project gets its round, also when the finished one has the older round', async (t) => {
  const w = await world(t);
  const done = await w.draft('Recipe box');
  const open = await w.draft('Chore list');
  await w.send(done);
  await w.send(open);
  w.s.db.prepare('UPDATE jobs SET created_at=1 WHERE project_id=?').run(done);
  await w.finishSetup(done);
  const job = w.claim()!;
  assert.equal(one<{ project_id: string }>(w.s.db, 'SELECT project_id FROM jobs WHERE id=?', job.id).project_id, open);
  assert.equal(w.claim(), null);
  assert.equal(w.jobs().find((j) => j.project_id === done)!.state, 'queued');
});

test('a round of a finished project does not move from a machine that is asleep', async (t) => {
  const w = await world(t);
  const id = await w.draft('Recipe box');
  await w.send(id);
  await w.finishSetup(id);
  const other = w.join('Desktop');
  w.s.db.prepare("UPDATE machines SET state='asleep' WHERE id=?").run(w.machineId);
  const before = w.jobs();
  assert.equal(w.claim(other), null);
  assert.deepEqual(w.jobs(), before);
});

test('a round that was handed out before the finish can still be finished', async (t) => {
  const w = await world(t);
  const id = await w.draft('Recipe box');
  await w.send(id);
  const job: ClaimedJob = w.claim()!;
  await w.finishSetup(id);
  storeEvents(w.ctx, w.machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: 0.02, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  finishWork(w.ctx, w.machineId, job.id, { result: ASKS });
  assert.equal(w.jobs()[0].state, 'done');
  assert.equal((await w.view(id)).state, 'questions');
});

test('the refusals a first message can meet say that nothing was asked or spent', () => {
  for (const code of ['start_talk_no_machine', 'start_talk_no_provider', 'start_talk_idea_long'] as const) {
    const { plain } = words(code, { max: 10 });
    assert.ok(plain.endsWith(' Nothing was asked, and nothing was spent.'), plain);
    assert.doesNotMatch(plain, /Nothing was changed/);
  }
});
