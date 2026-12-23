// The line the start talk adds to its last round (server/engine/start-job.ts): after an answer that could not be used, the
// model is told what was wrong with it, and a try that got no answer at all keeps that line. Through the routes, with a
// claim and a finish for each round.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork } from '../server/engine/report.ts';
import { startPrompt } from '../server/engine/roles/start.ts';
import type { FinishRequest, JobResult, StartPayload } from '../shared/runner-api.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const ANSWERS = ['Me and my family.', 'Our phones.'];
const PAIRS = QUESTIONS.map((question, i) => ({ question, answer: ANSWERS[i] }));
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
/** Text of a refused answer, which must never reach a prompt. */
const SECRET = 'Zebra-model-text';

const ok = (answer: unknown): JobResult => ({ outcome: 'ok', answer });
const ASKS = ok({ questions: QUESTIONS, summary: null });
const REPEATS = ok({ questions: ['who uses it'], summary: null });
const GIVES = ok({ questions: [], summary: SUMMARY });

const LINES = {
  start_repeated: 'Your last answer only asked what they have already answered, so it was not used. There is nothing left to ask: give the summary from what they said.',
  start_summary: 'Your last answer had no usable summary, so it was not used. Give every part of the summary, each within its limit, and an empty list of questions.',
  start_questions: 'Your last answer had questions beside the summary, so it was not used. Give the summary and an empty list of questions.',
  start_unreadable: 'Your last answer did not have the form that was asked for, so it was not used. Answer with the summary and an empty list of questions, in that form.',
};
type Code = keyof typeof LINES;

/** For each of the three refusals, an answer of the last round that earns it. */
const REFUSED: [Exclude<Code, 'start_repeated'>, JobResult][] = [
  ['start_summary', ok({ questions: [], summary: { ...SUMMARY, name: SECRET.repeat(20) } })],
  ['start_questions', ok({ questions: [SECRET], summary: SUMMARY })],
  ['start_unreadable', ok(SECRET)],
];

/** The ways a round ends with no answer at all. `lost` is a lease that runs out, so it has no result. */
const NO_ANSWER: [string, FinishRequest | 'lost'][] = [
  ['start_talk_failed', { result: { outcome: 'error', detail: 'it took too long' } }],
  ['start_talk_limit', { result: { outcome: 'limit', limit: { window: 'five_hour', tech: 'limit' } } }],
  ['start_talk_machine', { result: { outcome: 'env_failed', detail: 'no room left' } }],
  ['start_talk_failed', { error: 'the job broke' }],
  ['start_talk_lost', 'lost'],
];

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
  /** A message that is taken, its job claimed and then ended; gives what the job was asked. */
  const round = async (body: unknown, end: FinishRequest | JobResult | 'lost') => {
    // A usage limit or a machine failure holds work back for a while; the owner tries again once that is over.
    s.db.prepare('UPDATE jobs SET ended_at=0 WHERE ended_at IS NOT NULL').run();
    s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(machineId);
    const r = await s.call('POST', path, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
    if (end === 'lost') {
      s.db.prepare('UPDATE jobs SET lease_until=0 WHERE id=?').run(job.id);
      assert.equal(expireLeases(ctx).length, 1);
    } else {
      finishWork(ctx, machineId, job.id, 'outcome' in end ? { result: end } : end);
    }
    return job.payload as unknown as StartPayload;
  };
  return { view, round };
}
type World = Awaited<ReturnType<typeof world>>;

/** An idea and two rounds of answered questions, so that the next one is the last. Gives what the second round was asked. */
async function twoRounds(w: World) {
  await w.round({ idea: IDEA }, ASKS);
  await w.round({ answers: ANSWERS }, ok({ questions: ['How often?'], summary: null }));
}

/** The prompt has the line of `code` once and no other one, or none at all. */
function hasOnly(prompt: string, code: Code | null, label = '') {
  const lines = prompt.split('\n');
  for (const [other, line] of Object.entries(LINES)) {
    assert.equal(lines.filter((l) => l === line).length, other === code ? 1 : 0, `${label} ${other}`);
  }
}

/** The last round: every answer is given, so 'again' asks it after a failed one. */
async function lastRound(w: World, end: FinishRequest | JobResult) {
  await twoRounds(w);
  return w.round({ answers: ['Every day.'] }, end);
}

test('after a refusal in the last round, asking again tells what was wrong', async (t) => {
  for (const [code, answer] of REFUSED) {
    const w = await world(t);
    hasOnly((await lastRound(w, answer)).prompt, null, code);
    assert.equal((await w.view()).failure.code, code);
    const { prompt, talk } = await w.round({ again: true }, GIVES);
    assert.match(prompt, /this is round 3\./, code);
    hasOnly(prompt, code, code);
    assert.doesNotMatch(prompt, new RegExp(SECRET), code);
    assert.equal(prompt, startPrompt({ ...talk, round: 3, refused: code }), code);
  }
});

test('two refusals in a row give only the newest line', async (t) => {
  const w = await world(t);
  await lastRound(w, REFUSED[0][1]);
  await w.round({ again: true }, REFUSED[1][1]);
  hasOnly((await w.round({ again: true }, REFUSED[2][1])).prompt, 'start_questions');
  hasOnly((await w.round({ again: true }, GIVES)).prompt, 'start_unreadable');
});

test('a try that got no answer keeps the line about repeated questions', async (t) => {
  for (const [code, end] of NO_ANSWER) {
    const w = await world(t);
    await w.round({ idea: IDEA }, ASKS);
    await w.round({ answers: ANSWERS }, REPEATS);
    hasOnly((await w.round({ again: true }, end)).prompt, 'start_repeated', code);
    assert.equal((await w.view()).failure.code, code);
    // And after two such tries in a row.
    hasOnly((await w.round({ again: true }, end)).prompt, 'start_repeated', code);
    const { prompt, talk } = await w.round({ again: true }, GIVES);
    assert.match(prompt, /this is round 3\./, code);
    hasOnly(prompt, 'start_repeated', code);
    assert.deepEqual(talk, { idea: IDEA, answered: PAIRS });
  }
});

test('a try that got no answer keeps the line about a refused summary', async (t) => {
  for (const [code, end] of NO_ANSWER) {
    const w = await world(t);
    await lastRound(w, REFUSED[0][1]);
    hasOnly((await w.round({ again: true }, end)).prompt, 'start_summary', code);
    assert.equal((await w.view()).failure.code, code);
    hasOnly((await w.round({ again: true }, end)).prompt, 'start_summary', code);
    const { prompt } = await w.round({ again: true }, GIVES);
    assert.match(prompt, /this is round 3\./, code);
    hasOnly(prompt, 'start_summary', code);
  }
});

test('a usable answer or a new idea ends the line', async (t) => {
  const w = await world(t);
  await lastRound(w, REFUSED[0][1]);
  await w.round({ again: true }, GIVES);
  assert.equal((await w.view()).state, 'summary');
  const fresh = await w.round({ idea: 'A list of chores' }, ASKS);
  assert.match(fresh.prompt, /this is round 1\./);
  hasOnly(fresh.prompt, null);
  hasOnly((await w.round({ answers: ANSWERS }, ASKS)).prompt, null);

  const other = await world(t);
  await lastRound(other, REFUSED[0][1]);
  const idea = await other.round({ idea: 'A list of chores' }, ASKS);
  assert.match(idea.prompt, /this is round 1\./);
  hasOnly(idea.prompt, null);
});

test('a refusal in an earlier round is asked again with the same prompt', async (t) => {
  for (const [code, answer] of REFUSED) {
    for (const second of [false, true]) {
      const w = await world(t);
      let failed: StartPayload;
      if (second) {
        await w.round({ idea: IDEA }, ASKS);
        failed = await w.round({ answers: ANSWERS }, answer);
      } else {
        failed = await w.round({ idea: IDEA }, answer);
      }
      const { prompt } = await w.round({ again: true }, GIVES);
      assert.equal(prompt, failed.prompt, `${code} ${second}`);
      hasOnly(prompt, null, code);
    }
  }
});
