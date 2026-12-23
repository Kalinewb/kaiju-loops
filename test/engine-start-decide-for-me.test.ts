// A question left to the app ("Decide for me"): the message, what is stored, and what the prompt says, apart from typed text
// with the same words. A new job's summary needs its assumptions; a talk or summary stored before that is still read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { START_SCHEMA, asksAssumptions, readStartAnswer, startPrompt } from '../server/engine/roles/start.ts';
import type { StartPayload } from '../shared/runner-api.ts';
import { DECIDE_FOR_ME } from '../shared/start-talk.ts';
import { words } from '../shared/words.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const OLD = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype' };
const FULL = { ...OLD, assumptions: ['It is used on a phone.'] };
const dataOf = (prompt: string) => JSON.parse(prompt.split('\n').at(-1)!);

async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const path = `/api/projects/${id}/start-talk`;
  const post = (body: unknown) => s.call('POST', path, body);
  const view = async () => (await s.call('GET', path)).json;
  /** The machine takes the waiting round and gives this answer; the round's payload comes back. */
  const answer = (given: unknown) => {
    const job = claimWork(s.app.engine, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
    finishWork(s.app.engine, machineId, job.id, { result: { outcome: 'ok', answer: given } });
    return job.payload as unknown as StartPayload;
  };
  /** Changes the newest job's payload to what an earlier version stored. */
  const rewrite = (change: (payload: any) => void) => {
    const job = s.db.prepare('SELECT id, payload FROM jobs ORDER BY rowid DESC LIMIT 1').get() as { id: string; payload: string };
    const payload = JSON.parse(job.payload);
    change(payload);
    s.db.prepare('UPDATE jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), job.id);
  };
  await post({ idea: IDEA });
  answer({ questions: QUESTIONS, summary: null });
  return { s, post, view, answer, rewrite };
}

/** The stored form of a job from before `assumptions`. `list` is what it asked for in their place, if anything. */
const formBefore = (list?: string) => (payload: any) => {
  const { summary } = payload.schema.properties;
  summary.required = ['name', 'text', 'first_steps', 'stage', ...(list ? [list] : [])];
  if (list) summary.properties[list] = summary.properties.assumptions;
  delete summary.properties.assumptions;
};

test('the choice and the same typed words are stored apart, and the prompt tells them apart', async (t) => {
  const w = await world(t);
  assert.equal((await w.post({ answers: [{ decide: true }, ` ${DECIDE_FOR_ME} `] })).status, 200);
  assert.deepEqual((await w.view()).answered, [
    { question: QUESTIONS[0], answer: DECIDE_FOR_ME, decide: true }, { question: QUESTIONS[1], answer: DECIDE_FOR_ME },
  ]);
  const { prompt } = w.answer({ questions: [], summary: FULL });
  assert.deepEqual(dataOf(prompt), {
    idea: IDEA, answered: [{ question: QUESTIONS[0], decide_for_me: true }, { question: QUESTIONS[1], answer: DECIDE_FOR_ME }],
  });
});

test('anything but the exact choice or a text is refused and makes no job', async (t) => {
  const w = await world(t);
  const jobs = () => (w.s.db.prepare('SELECT count(*) AS n FROM jobs').get() as { n: number }).n;
  const before = jobs();
  for (const bad of [null, true, {}, [], { decide: false }, { decide: 'yes' }, { decide: true, answer: 'Me.' }]) {
    const r = await w.post({ answers: ['Me.', bad] });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json.error, words('start_talk_bad_request').plain);
  }
  assert.equal((await w.post({ answers: [{ decide: true }] })).json.error, words('start_talk_answer_count').plain);
  assert.equal(jobs(), before);
});

test('a question left to the app is not asked again, also when a failed round is tried again', async (t) => {
  const w = await world(t);
  await w.post({ answers: [{ decide: true }, 'A phone.'] });
  w.answer('nothing that can be read');
  const { answered } = await w.view();
  assert.equal((await w.post({ again: true })).status, 200);
  assert.deepEqual((await w.view()).answered, answered);
  w.answer({ questions: [QUESTIONS[0], 'Is it for the web?'], summary: null });
  assert.deepEqual((await w.view()).questions, ['Is it for the web?']);
});

test('a talk stored before the choice had its own mark is read and goes on', async (t) => {
  const w = await world(t);
  await w.post({ answers: ['Me.', 'A phone.'] });
  const stored = QUESTIONS.map((question) => ({ question, answer: DECIDE_FOR_ME }));
  w.rewrite((payload) => { payload.talk.answered = stored; });
  w.answer({ questions: ['Is it for the web?'], summary: null });
  assert.deepEqual((await w.view()).answered, stored);
  assert.equal((await w.post({ answers: [{ decide: true }] })).status, 200);
  const { prompt } = w.answer({ questions: [], summary: FULL });
  assert.deepEqual(dataOf(prompt).answered, [...stored, { question: 'Is it for the web?', decide_for_me: true }]);
});

test('a new job needs the assumptions; one from before is read without them or under their earlier name', async (t) => {
  const w = await world(t);
  await w.post({ idea: 'A list of chores' });
  w.answer({ questions: [], summary: OLD });
  const refused = await w.view();
  assert.equal(refused.state, 'failed');
  assert.deepEqual(refused.failure, { code: 'start_summary', tech: words('start_summary').tech, plain: words('start_summary').plain });

  w.rewrite(formBefore());
  assert.deepEqual((await w.view()).summary, { ...OLD, assumptions: [] });

  await w.post({ idea: 'A shop' });
  w.answer({ questions: [], summary: { ...OLD, assumed: ['Only you use it.'] } });
  assert.equal((await w.view()).state, 'failed', 'the earlier name is not taken from a new job');
  w.rewrite(formBefore('assumed'));
  assert.deepEqual((await w.view()).summary, { ...OLD, assumptions: ['Only you use it.'] });
});

test('the form of the job says whether assumptions were asked for', () => {
  assert.equal(asksAssumptions(START_SCHEMA), true);
  for (const schema of [{}, { properties: {} }, { properties: { summary: {} } }, { properties: { summary: { required: ['name', 'assumed'] } } }]) {
    assert.equal(asksAssumptions(schema), false);
  }
  const both = { ...FULL, assumed: [] };
  for (const older of [false, true]) assert.equal(readStartAnswer({ questions: [], summary: both }, { last: false, older }).ok, false);
});

test('the prompt asks for concrete examples, for questions only while it may ask', () => {
  for (const round of [1, 2, 3]) {
    const prompt = startPrompt({ idea: IDEA, answered: [], round });
    assert.equal(/What happens when two people book the same time\?/.test(prompt), round < 3, `round ${round}`);
    assert.match(prompt, /a concrete example, such as 'When two people book the same time, the first one gets it', not a general wish/);
  }
});
