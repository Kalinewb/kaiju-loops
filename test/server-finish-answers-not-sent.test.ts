// Finishing the setup while a later round of the start talk is queued says what is true: answers were not sent on, or
// an idea was not asked, without claiming nothing was spent when an earlier one cost money.
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { JobResult } from '../shared/runner-api.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const ANSWERS = {
  code: 'start_talk_answers_not_sent',
  tech: 'setup finished while a later start talk round was queued: the answers are not handed out',
  plain: 'Your last answers were not sent on, because the setup was finished first. To have your idea built, send it with "+ Idea".',
};
const NOT_ASKED = {
  code: 'start_talk_not_asked',
  tech: 'setup finished while a start talk round was queued: the round is not handed out',
  plain: 'Your idea was not asked, because the setup was finished first. To have it built, send it with "+ Idea".',
};
const AS_BEFORE = { ...NOT_ASKED, plain: 'Your idea was not asked, because the setup was finished first. Nothing was spent. To have it built, send it with "+ Idea".' };
const QUESTIONS: JobResult = { outcome: 'ok', answer: { questions: ['Who uses it?'], summary: null } };
const SUMMARY: JobResult = { outcome: 'ok', answer: { questions: [], summary: { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] } } };

/** A logged-in owner, a ready machine with a working AI provider, and one draft that can be finished. */
async function world(t: test.TestContext, values: Record<string, unknown> = { repo_url: 'https://github.com/someone/thing', name: 'Recipe box' }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  const machineId = joinMachine(s.db, 'Laptop').machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  assert.equal((await s.call('PATCH', `/api/projects/${id}`, values)).status, 200);
  const talk = async (body: object) => {
    const r = await s.call('POST', `/api/projects/${id}/start-talk`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const send = () => talk({ idea: 'A place for my recipes' });
  const finish = () => s.call('POST', `/api/projects/${id}/finish`, {});
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  /** A computer takes the round, says what it cost, and answers. */
  const answer = (result: JobResult, cost = 0) => {
    const job = claim();
    if (cost) {
      storeEvents(ctx, machineId, job.id, [{
        id: randomUUID(), kind: 'model_run',
        data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
      }]);
    }
    finishWork(ctx, machineId, job.id, { result });
  };
  const state = async () => (await s.call('GET', `/api/projects/${id}/start-talk`)).json.state as string;
  return { s, send, talk, finish, claim, answer, state };
}

/** Finishes, undoes it, and finishes again: the same note both times. */
async function noteTwice(w: Awaited<ReturnType<typeof world>>, expected: object) {
  const first = await w.finish();
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.note, expected);
  assert.equal((await w.s.call('POST', `/api/undo/${first.headers.get('x-change-id')}`, {})).status, 200);
  assert.equal(await w.state(), 'waiting');
  assert.deepEqual((await w.finish()).json.note, expected);
}

test('answers still queued at the finish: they were not sent on, and nothing claims the idea was not asked', async (t) => {
  const w = await world(t);
  await w.send();
  w.answer(QUESTIONS, 0.4);
  await w.talk({ answers: ['Me'] });
  assert.equal(await w.state(), 'waiting');
  await noteTwice(w, ANSWERS);
  for (const said of [ANSWERS.tech, ANSWERS.plain]) assert.doesNotMatch(said, /was not asked|Nothing was spent/);
});

test("a later idea queued after one that cost money: not asked, without 'Nothing was spent'", async (t) => {
  const w = await world(t);
  await w.send();
  w.answer(SUMMARY, 0.4);
  await w.talk({ idea: 'A place for my books' });
  assert.equal(await w.state(), 'waiting');
  await noteTwice(w, NOT_ASKED);
});

test('a first idea that is queued and cost nothing: the words as before', async (t) => {
  const w = await world(t);
  await w.send();
  await noteTwice(w, AS_BEFORE);
});
