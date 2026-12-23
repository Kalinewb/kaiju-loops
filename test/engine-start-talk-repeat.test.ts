// The start talk never asks again what the owner has already answered: the check (server/engine/roles/start.ts), the
// prompt, and what the talk shows (server/engine/start-job.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { Outbox } from '../server/engine/context.ts';
import { finishWork } from '../server/engine/report.ts';
import { readStartAnswer, startPrompt } from '../server/engine/roles/start.ts';
import { makeStartJob, startTalk } from '../server/engine/start-job.ts';
import type { StartTalkInput } from '../server/engine/start-job.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { T0, clock, joinMachine, makeCtx } from './helpers/engine.ts';

const PAIR = { question: 'Who uses it?', answer: 'Me and my family.' };
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const asks = (...questions: string[]) => ({ questions, summary: null });
const REPEATED = { ok: false, code: 'start_repeated', why: words('start_repeated').plain };

test('a question already answered is dropped, however it is written', () => {
  const read = readStartAnswer(asks(' who  uses it ', 'What should it do?'), { last: false, answered: [PAIR] });
  assert.deepEqual(read, { ok: true, questions: ['What should it do?'] });
});

test('only repeats are refused with fixed words and nothing the model wrote', () => {
  const read = readStartAnswer(asks('WHO uses it?!', 'who uses it'), { last: false, answered: [PAIR] });
  assert.deepEqual(read, REPEATED);
  assert.equal(words('start_repeated').plain, 'The questions were ones you had already answered, so they were not used.');
  assert.equal(words('start_repeated').tech, 'start talk answer refused: every question was already answered');
});

test('the same question twice in one answer counts once, with the first one\'s text', () => {
  assert.deepEqual(readStartAnswer(asks('A?', 'a'), { last: false }), { ok: true, questions: ['A?'] });
});

test('without answered pairs the result is as before', () => {
  assert.deepEqual(readStartAnswer(asks(' Who uses it? ', 'What should it do?'), { last: false }),
    { ok: true, questions: ['Who uses it?', 'What should it do?'] });
});

test('the limit of three is checked before repeats are dropped', () => {
  const read = readStartAnswer(asks('Who uses it?', 'B?', 'C?', 'D?'), { last: false, answered: [PAIR] });
  assert.equal(!read.ok && read.code, 'start_questions');
});

test('a summary is taken whatever was answered', () => {
  for (const last of [false, true]) {
    assert.deepEqual(readStartAnswer({ questions: [], summary: SUMMARY }, { last, answered: [PAIR] }), { ok: true, summary: SUMMARY });
  }
});

test('the prompt says not to ask again in every round that may ask', () => {
  const line = 'Never ask something they have already answered.';
  for (const round of [1, 2, 3]) {
    assert.equal(startPrompt({ idea: 'Recipes', answered: [PAIR], round }).split('\n').includes(line), round < 3, `round ${round}`);
  }
});

/** A second round, answered after the first pair, with these questions; returns what the talk then shows. */
function secondRound(t: test.TestContext, ...questions: string[]) {
  const s = setup(); t.after(s.close);
  const c = clock(); const ctx = makeCtx(s.db, c, s.dir);
  const machineId = joinMachine(s.db, 'Laptop').machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('new','RB','Recipe box',?)").run(T0);
  s.db.prepare("INSERT INTO loops (project_id) VALUES ('new')").run();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('cli','claude-code','cli','[]',?)").run(T0);
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli',1)").run(machineId);
  const round = (answered: StartTalkInput['answered'], reply: string[]) => {
    c.tick();
    assert.equal(makeStartJob(ctx, new Outbox(), 'new', { idea: 'Recipes', answered }).ok, true);
    const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
    finishWork(ctx, machineId, job.id, { result: { outcome: 'ok', answer: asks(...reply) } });
  };
  round([], [PAIR.question]);
  round([PAIR], questions);
  return startTalk(s.db, 'new');
}

test('in a second round the talk shows only the new question', (t) => {
  const view = secondRound(t, 'who uses it', 'What should it do?');
  assert.equal(view.state, 'questions');
  assert.deepEqual(view.questions, ['What should it do?']);
  assert.equal(view.failure, null);
});

test('a second round with only repeats is a failed round with both wordings', (t) => {
  const view = secondRound(t, 'who uses it');
  assert.equal(view.state, 'failed');
  assert.deepEqual(view.questions, []);
  const w = words('start_repeated');
  assert.deepEqual(view.failure, { code: 'start_repeated', tech: w.tech, plain: w.plain });
});
