// "Decide for me" and what was assumed (docs/PRODUCT.md "From idea to a working app", step 1): the summary names what the
// AI chose by itself, the prompt of every round says so, and summaries stored before this are still read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import {
  MAX_ASSUMED, MAX_ASSUMPTION, MAX_ROUNDS, START_SCHEMA, readStartAnswer, startPrompt,
} from '../server/engine/roles/start.ts';
import type { ClaimedJob, JobResult, StartPayload } from '../shared/runner-api.ts';
import { DECIDE_FOR_ME } from '../shared/start-talk.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const OLD = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe', 'Find a recipe'], stage: 'prototype' };
const gives = (assumed: unknown) => ({ questions: [], summary: { ...OLD, assumed } });

test('the limits and the form that is asked for', () => {
  assert.equal(MAX_ASSUMED, 6);
  assert.equal(MAX_ASSUMPTION, 200);
  const s = START_SCHEMA.properties.summary as unknown as { properties: { assumed: { type: string; maxItems: number; minItems?: number; description: string } } };
  assert.equal(s.properties.assumed.type, 'array');
  assert.equal(s.properties.assumed.maxItems, 6);
  assert.equal(s.properties.assumed.minItems, undefined);
  assert.match(s.properties.assumed.description, /did not say/);
});

test('a summary with none, one or six assumptions is read, each trimmed', () => {
  for (const list of [[], ['It is used on a phone.'], Array.from({ length: 6 }, (_, i) => `Choice ${i}`), ['x'.repeat(MAX_ASSUMPTION)]]) {
    const raw = gives(list.map((line) => `  ${line}\n`));
    for (const last of [false, true]) {
      assert.deepEqual(readStartAnswer(raw, { last }), { ok: true, summary: { ...OLD, assumed: list } });
    }
  }
});

test('a list that is wrong refuses the summary and repeats nothing of it', () => {
  const secret = 'ZZSECRETZZ';
  const bad = [
    Array(7).fill(secret), [''], ['  '], [secret, 'x'.repeat(MAX_ASSUMPTION + 1)], [`${secret}\n${secret}`], [`${secret}\u2028b`],
    [secret, 4], [null], secret, null, { 0: secret }, 3, undefined,
  ];
  for (const assumed of bad) {
    const r = readStartAnswer(gives(assumed), { last: false });
    assert.deepEqual(r, { ok: false, code: 'start_summary', why: words('start_summary').plain }, JSON.stringify(assumed));
    assert.ok(!JSON.stringify(r).includes(secret));
  }
});

test('a summary stored without the list is read and has no such key', () => {
  const r = readStartAnswer({ questions: [], summary: OLD }, { last: false });
  assert.ok(r.ok && 'summary' in r);
  assert.deepEqual(r.summary, OLD);
  assert.ok(!('assumed' in r.summary));
});

test('every round says what Decide for me means and asks for the assumptions', () => {
  assert.equal(DECIDE_FOR_ME, 'Decide for me');
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    for (const extra of [{}, { repeated: true }, { refused: 'start_summary' as const }]) {
      const prompt = startPrompt({ idea: 'A list', answered: [], round, ...extra });
      assert.match(prompt, /exactly 'Decide for me' means that you choose what suits most people, and you do not ask about it again/);
      assert.match(prompt, /list in `assumed`, in plain words, everything in it that the person did not say/);
      assert.equal(/one the person can leave to you/.test(prompt), round < MAX_ROUNDS, `round ${round}`);
    }
  }
});

const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const ASSUMED = ['It is used on a phone.'];

test('through the app: the answers are kept, the assumptions shown, and only the first steps become goals', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const path = `/api/projects/${id}/start-talk`;
  const view = async () => (await s.call('GET', path)).json;
  const round = async (body: unknown, result: JobResult) => {
    const r = await s.call('POST', path, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const job: ClaimedJob = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
    finishWork(ctx, machineId, job.id, { result });
    return job.payload as unknown as StartPayload;
  };

  await round({ idea: IDEA }, { outcome: 'ok', answer: { questions: QUESTIONS, summary: null } });
  const payload = await round({ answers: [DECIDE_FOR_ME, DECIDE_FOR_ME] }, { outcome: 'ok', answer: gives(ASSUMED) });
  const answered = QUESTIONS.map((question) => ({ question, answer: DECIDE_FOR_ME }));
  assert.deepEqual(JSON.parse(payload.prompt.split('\n').at(-1)!), { idea: IDEA, answered });
  assert.deepEqual((await view()).summary, { ...OLD, assumed: ASSUMED });
  assert.deepEqual((await view()).answered, answered);

  // A summary that was stored before the list was asked for still shows.
  await round({ idea: 'A list of chores' }, { outcome: 'ok', answer: { questions: [], summary: OLD } });
  const old = await view();
  assert.equal(old.state, 'summary');
  assert.deepEqual(old.summary, OLD);

  await round({ idea: IDEA }, { outcome: 'ok', answer: gives(ASSUMED) });
  const used = await s.call('POST', `${path}/use`);
  assert.equal(used.status, 200, JSON.stringify(used.json));
  assert.deepEqual(all<{ title: string }>(s.db, 'SELECT title FROM goals ORDER BY rank, created_at, id').map((g) => g.title), OLD.first_steps);
});
