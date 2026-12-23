// The start talk after a round whose questions had all been answered before (server/engine/start-job.ts): asking again is
// the last round, which takes only a summary, so the owner does not pay for the same question again. Through the routes,
// with a claim and a finish for each round.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { startPrompt } from '../server/engine/roles/start.ts';
import type { JobResult, StartPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const ANSWERS = ['Me and my family.', 'Our phones.'];
const PAIRS = QUESTIONS.map((question, i) => ({ question, answer: ANSWERS[i] }));
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const ASKS: JobResult = { outcome: 'ok', answer: { questions: QUESTIONS, summary: null } };
const REPEATS: JobResult = { outcome: 'ok', answer: { questions: ['who uses it'], summary: null } };
const GIVES: JobResult = { outcome: 'ok', answer: { questions: [], summary: SUMMARY } };
const LINE = 'Your last answer only asked what they have already answered, so it was not used. There is nothing left to ask: give the summary from what they said.';

/** A logged-in owner, a ready machine with a working AI provider, and a draft project made through the app. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const added = await s.call('POST', '/api/projects', {});
  const path = `/api/projects/${added.json.id as string}/start-talk`;
  const view = async () => (await s.call('GET', path)).json;
  const send = async (body: unknown) => {
    const r = await s.call('POST', path, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  /** A message that is taken, then its job claimed and finished; gives what the job was asked. */
  const round = async (body: unknown, result: JobResult) => {
    await send(body);
    const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
    finishWork(ctx, machineId, job.id, { result });
    return job.payload as unknown as StartPayload;
  };
  /** What the newest job was asked, also when no machine may take it yet. */
  const queued = () => JSON.parse(one<{ payload: string }>(s.db, 'SELECT payload FROM jobs ORDER BY rowid DESC LIMIT 1').payload) as StartPayload;
  return { view, send, round, queued };
}
type World = Awaited<ReturnType<typeof world>>;

/** An idea, its first questions answered, and a second round that only repeats one of them. */
async function stuck(w: World) {
  await w.round({ idea: IDEA }, ASKS);
  await w.round({ answers: ANSWERS }, REPEATS);
  assert.equal((await w.view()).failure.code, 'start_repeated');
}

const times = (prompt: string) => prompt.split('\n').filter((l) => l === LINE).length;

test('asking again after only repeated questions is the last round, told why', async (t) => {
  const w = await world(t);
  await stuck(w);
  const { prompt, talk } = await w.round({ again: true }, GIVES);
  assert.match(prompt, /this is round 3\./);
  assert.match(prompt, /This is the last round/);
  assert.equal(times(prompt), 1);
  assert.deepEqual(talk, { idea: IDEA, answered: PAIRS });

  const view = await w.view();
  assert.equal(view.state, 'summary');
  assert.deepEqual(view.summary, SUMMARY);
});

test('questions are not taken in that round, and asking again stays in the last one', async (t) => {
  const w = await world(t);
  await stuck(w);
  await w.round({ again: true }, { outcome: 'ok', answer: { questions: ['How often?'], summary: null } });
  const view = await w.view();
  assert.equal(view.state, 'failed');
  assert.equal(view.failure.code, 'start_summary');
  assert.equal(view.failure.plain, words('start_summary').plain);

  const { prompt } = await w.round({ again: true }, GIVES);
  assert.match(prompt, /this is round 3\./);
  assert.equal(times(prompt), 0);
});

test('a second round that failed for another reason is asked again as it was', async (t) => {
  const reasons: [string, JobResult][] = [
    ['start_talk_failed', { outcome: 'error', detail: 'it took too long' }],
    ['start_talk_limit', { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' } }],
    ['start_unreadable', { outcome: 'ok', answer: 'not the asked shape' }],
  ];
  for (const [code, result] of reasons) {
    const w = await world(t);
    await w.round({ idea: IDEA }, ASKS);
    const failed = await w.round({ answers: ANSWERS }, result);
    assert.equal((await w.view()).failure.code, code);
    await w.send({ again: true });
    assert.match(w.queued().prompt, /this is round 2\./, code);
    assert.equal(w.queued().prompt, failed.prompt, code);
  }
});

test('a new idea after only repeated questions starts at round 1', async (t) => {
  const w = await world(t);
  await stuck(w);
  const { prompt, talk } = await w.round({ idea: 'A list of chores' }, ASKS);
  assert.deepEqual(talk, { idea: 'A list of chores', answered: [] });
  assert.match(prompt, /this is round 1\./);
  assert.equal(times(prompt), 0);
});

test('without the new argument the prompt is the same as with it false', () => {
  for (const round of [1, 2, 3]) {
    const input = { idea: IDEA, answered: PAIRS, round };
    assert.equal(startPrompt(input), startPrompt({ ...input, repeated: false }));
    assert.equal(times(startPrompt(input)), 0);
    assert.equal(times(startPrompt({ ...input, repeated: true })), 1);
  }
});
