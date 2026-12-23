// Changing one earlier answer of the start talk (server/routes/project-start.ts): the next round is asked with every other
// answer kept, the round number stays where it is, and taking that round back brings the old answer back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { MAX_ANSWER, MAX_ROUNDS } from '../server/engine/roles/start.ts';
import type { JobResult, StartPayload } from '../shared/runner-api.ts';
import { DECIDE_FOR_ME } from '../shared/start-talk.ts';
import { START_TALK_CHANGE_REFUSAL_CODES, words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const [WHO, WHERE, SHARE] = ['Who uses it?', 'On what do they use it?', 'Can they share a recipe?'];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const asks = (...questions: string[]): JobResult => ({ outcome: 'ok', answer: { questions, summary: null } });
const gives = (over: Record<string, unknown> = {}): JobResult => ({ outcome: 'ok', answer: { questions: [], summary: { ...SUMMARY, ...over } } });
const change = (question: string, answer: unknown) => ({ change: { question, answer } });
type Asked = StartPayload & { round: number; line?: string };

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
  /** A message that is taken, then its job claimed and finished; gives what the job was asked. */
  const round = async (body: unknown, result: JobResult) => {
    const r = await send(body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const { payload } = one<{ payload: string }>(s.db, 'SELECT payload FROM jobs ORDER BY rowid DESC LIMIT 1');
    finish(claim().id, result);
    return JSON.parse(payload) as Asked;
  };
  const refused = async (body: unknown, status: number, code: string, params: WordParams = {}) => {
    const before = jobs();
    const r = await send(body);
    const w = words(code, params);
    assert.deepEqual([r.status, r.json.code, r.json.tech, r.json.error], [status, code, w.tech, w.plain], JSON.stringify(body).slice(0, 80));
    assert.notEqual(w.tech, w.plain);
    assert.deepEqual(jobs(), before);
  };
  return { s, id, path, send, view, jobs, claim, finish, round, refused };
}
type World = Awaited<ReturnType<typeof world>>;

/** The first two questions are answered, and the second round ends in `result`. */
async function answered(w: World, result: JobResult) {
  await w.round({ idea: IDEA }, asks(WHO, WHERE));
  return w.round({ answers: ['Me.', { decide: true }] }, result);
}
const WHERE_LEFT = { question: WHERE, answer: DECIDE_FOR_ME, decide: true };

test('a change after the summary asks again with that answer replaced and the others kept, in order', async (t) => {
  const w = await world(t);
  await answered(w, gives());
  const asked = await w.round(change(WHO, '  My whole street. '), gives({ name: 'Street recipes' }));
  const now = [{ question: WHO, answer: 'My whole street.' }, WHERE_LEFT];
  assert.deepEqual(asked.talk, { idea: IDEA, answered: now });
  assert.ok(asked.prompt.includes('My whole street.') && !asked.prompt.includes('"Me."'));
  const view = await w.view();
  assert.deepEqual([view.state, view.summary.name, view.answered], ['summary', 'Street recipes', now]);
});

test('a typed answer can be left to the app, and one left to the app can be typed', async (t) => {
  const w = await world(t);
  await answered(w, gives());
  await w.round(change(WHO, { decide: true }), gives());
  const asked = await w.round(change(WHERE, 'A phone.'), gives());
  assert.deepEqual(asked.talk.answered, [{ question: WHO, answer: DECIDE_FOR_ME, decide: true }, { question: WHERE, answer: 'A phone.' }]);
});

test('a change keeps the round, whether questions are open or a summary is there', async (t) => {
  const w = await world(t);
  assert.equal((await answered(w, asks(SHARE))).round, 2);
  for (const answer of ['A.', 'B.', 'C.']) assert.equal((await w.round(change(WHO, answer), asks(SHARE))).round, 2, answer);
  assert.deepEqual((await w.view()).questions, [SHARE]);
  const last = await w.round({ answers: ['Yes.'] }, gives());
  assert.equal(last.round, MAX_ROUNDS);
  assert.deepEqual(last.talk.answered.map((a) => a.answer), ['C.', DECIDE_FOR_ME, 'Yes.']);
  assert.equal((await w.round(change(SHARE, 'No.'), gives())).round, MAX_ROUNDS);
});

test('in the last round a change takes only a summary', async (t) => {
  const w = await world(t);
  await answered(w, asks(SHARE));
  await w.round({ answers: ['Yes.'] }, gives());
  const asked = await w.round(change(WHO, 'My street.'), asks('Anything else?'));
  assert.match(asked.prompt, /This is the last round: give the summary and no questions\./);
  const view = await w.view();
  assert.deepEqual([view.state, view.failure.code, view.questions], ['failed', 'start_summary', []]);
});

test('a change after a failed round keeps its round, also when that round only repeated a question', async (t) => {
  for (const result of [asks(WHO), { outcome: 'error', detail: 'x' } as unknown as JobResult]) {
    const w = await world(t);
    await answered(w, result);
    assert.equal((await w.view()).state, 'failed');
    const asked = await w.round(change(WHO, 'My street.'), gives());
    assert.deepEqual([asked.round, asked.line], [2, undefined]);
  }
});

test('a changed round that failed is asked again with the new answer, in the same round', async (t) => {
  const w = await world(t);
  await answered(w, gives());
  await w.round(change(WHO, 'My street.'), { outcome: 'error', detail: 'x' } as unknown as JobResult);
  const asked = await w.round({ again: true }, gives());
  assert.deepEqual([asked.round, asked.talk.answered[0]!.answer], [2, 'My street.']);
});

test('a change taken back leaves the talk and its jobs as they were, with the old answer', async (t) => {
  for (const result of [gives(), asks(SHARE)]) {
    const w = await world(t);
    await answered(w, result);
    const before = [await w.view(), w.jobs()];
    assert.equal((await w.send(change(WHO, 'My street.'))).json.answered[0].answer, 'My street.');
    const r = await w.send({ stop: true });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, before[0]);
    assert.equal(r.json.answered[0].answer, 'Me.');
    assert.deepEqual([await w.view(), w.jobs()], before);
  }
});

test('a change that cannot be taken is refused with both wordings and makes no job', async (t) => {
  const w = await world(t);
  const [notAnswered] = START_TALK_CHANGE_REFUSAL_CODES;
  await w.refused(change(WHO, 'Me.'), 409, notAnswered); // no talk yet
  await w.round({ idea: IDEA }, asks(WHO, WHERE));
  await w.refused(change(WHO, 'Me.'), 409, notAnswered); // asked, but not answered
  await w.send({ answers: ['Me.', 'A phone.'] });
  await w.refused(change(WHO, 'My street.'), 409, 'start_talk_running'); // waits
  const job = w.claim();
  await w.refused(change(WHO, 'My street.'), 409, 'start_talk_running'); // runs
  w.finish(job.id, gives());

  await w.refused(change('What colour is it?', 'Red.'), 409, notAnswered);
  await w.refused(change(WHO, ' \n '), 400, 'start_talk_answer_empty');
  await w.refused(change(WHO, 'x'.repeat(MAX_ANSWER + 1)), 400, 'start_talk_answer_long', { max: MAX_ANSWER });
  for (const body of [
    { change: null }, { change: [] }, { change: WHO }, change(WHO, 1), change(WHO, { decide: false }), { change: { question: WHO } },
    { change: { question: 1, answer: 'x' } }, { change: { question: WHO, answer: 'x', more: 1 } }, { ...change(WHO, 'x'), again: true },
  ]) await w.refused(body, 400, 'start_talk_bad_request');

  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  await w.refused(change(WHO, 'My street.'), 409, 'start_talk_project_ready');
});

test('what a used summary filled in stays until the new one is used', async (t) => {
  const w = await world(t);
  await answered(w, gives());
  assert.equal((await w.s.call('POST', `${w.path}/use`)).status, 200);
  const filled = () => [
    { ...one(w.s.db, 'SELECT name, stage FROM projects WHERE id=?', w.id) },
    all<{ title: string }>(w.s.db, 'SELECT title FROM goals WHERE project_id=? ORDER BY rowid', w.id).map((g) => g.title),
  ];
  const before = filled();
  assert.deepEqual(before, [{ name: 'Recipe box', stage: 'prototype' }, ['Add a recipe']]);
  await w.round(change(WHO, 'My street.'), gives({ first_steps: ['Invite a neighbour'], stage: 'development' }));
  assert.deepEqual(filled(), before);
  assert.equal((await w.s.call('POST', `${w.path}/use`)).status, 200);
  assert.deepEqual(filled(), [{ name: 'Recipe box', stage: 'development' }, ['Add a recipe', 'Invite a neighbour']]);
});
