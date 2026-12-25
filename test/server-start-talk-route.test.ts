// The start talk through the app (server/routes/project-start.ts): the owner sends the idea and the answers, a machine
// claims and finishes each question job, and nothing else is made. Every refusal has its code and both wordings and makes
// no job. Undo of the draft takes the talk with it and keeps what it cost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { MAX_ANSWER, MAX_IDEA } from '../server/engine/roles/start.ts';
import { PROJECT_START_REFUSAL_CODES } from '../server/routes/project-start.ts';
import type { ClaimedJob, JobResult, StartPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { heldBody } from './helpers/held-body.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const ANSWERS = ['Me and my family.', 'Our phones.'];
const PAIRS = QUESTIONS.map((question, i) => ({ question, answer: ANSWERS[i] }));
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const ASKS: JobResult = { outcome: 'ok', answer: { questions: QUESTIONS, summary: null } };
const GIVES: JobResult = { outcome: 'ok', answer: { questions: [], summary: SUMMARY } };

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
  const id = added.json.id as string;
  const addChange = added.headers.get('x-change-id')!;
  const path = `/api/projects/${id}/start-talk`;
  const send = (body: unknown) => s.call('POST', path, body);
  const view = async () => (await s.call('GET', path)).json;
  const jobs = () => all<{ id: string; state: string }>(s.db, 'SELECT id, state FROM jobs ORDER BY rowid');
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** A message that is taken, then its job claimed and finished. */
  const round = async (body: unknown, result: JobResult) => {
    const r = await send(body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.state, 'waiting');
    const job = claim();
    finish(job, result);
    return job.payload as unknown as StartPayload;
  };
  /** The machine reports what a round cost. */
  const spend = (job: ClaimedJob, cost: number) => storeEvents(ctx, machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  return { s, ctx, machineId, id, addChange, path, send, view, jobs, claim, finish, round, spend };
}
type World = Awaited<ReturnType<typeof world>>;

/** The answer refuses with this code and its two wordings. */
function assertRefused(r: Reply, status: number, code: string, params: WordParams = {}, name = code) {
  const w = words(code, params);
  assert.equal(r.status, status, `${name}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, code, name);
  assert.equal(r.json.tech, w.tech, name);
  assert.equal(r.json.error, w.plain, name);
  assert.notEqual(r.json.tech, r.json.error, name);
}

/** A message that is refused makes no job and no undo line. */
async function refused(w: World, body: unknown, status: number, code: string, params: WordParams = {}) {
  const name = `${code} for ${JSON.stringify(body).slice(0, 80)}`;
  const before = JSON.stringify([w.jobs(), all(w.s.db, 'SELECT id FROM changes')]);
  assertRefused(await w.send(body), status, code, params, name);
  assert.equal(JSON.stringify([w.jobs(), all(w.s.db, 'SELECT id FROM changes')]), before, name);
}

/** The talk started nothing: no task, the project and its loop are still being set up. */
function nothingStarted(w: World) {
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 0);
  assert.equal(all(w.s.db, 'SELECT 1 FROM goals').length, 0);
  assert.equal(one<{ state: string }>(w.s.db, 'SELECT state FROM loops WHERE project_id=?', w.id).state, 'setting_up');
  assert.equal(one<{ setup_state: string }>(w.s.db, 'SELECT setup_state FROM projects WHERE id=?', w.id).setup_state, 'setting_up');
}

test('idea, questions, answers and summary, from end to end', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.view(), { state: 'none', idea: '', answered: [], questions: [], summary: null, failure: null, cost_usd: 0 });
  const lines = all(w.s.db, 'SELECT 1 FROM changes').length;

  const first = await w.send({ idea: `  ${IDEA}\n` });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json, { state: 'waiting', idea: IDEA, answered: [], questions: [], summary: null, failure: null, cost_usd: 0, wait: words('start_wait_pickup') });
  const job = w.claim();
  assert.equal((await w.view()).state, 'thinking');
  w.spend(job, 0.02);
  w.finish(job, ASKS);
  assert.deepEqual(await w.view(), { state: 'questions', idea: IDEA, answered: [], questions: QUESTIONS, summary: null, failure: null, cost_usd: 0.02 });

  const payload = await w.round({ answers: ANSWERS.map((a) => ` ${a} `) }, GIVES);
  assert.deepEqual(payload.talk, { idea: IDEA, answered: PAIRS });
  assert.match(payload.prompt, /round 2\./);
  assert.deepEqual(await w.view(), { state: 'summary', idea: IDEA, answered: PAIRS, questions: [], summary: SUMMARY, failure: null, cost_usd: 0.02 });
  assert.equal(w.jobs().length, 2);
  assert.equal(all(w.s.db, 'SELECT 1 FROM changes').length, lines, 'a round writes no undo line');
  nothingStarted(w);

  // After a summary the owner can start over with another idea.
  const again = await w.round({ idea: 'A list of chores' }, ASKS);
  assert.deepEqual(again.talk, { idea: 'A list of chores', answered: [] });
  assert.match(again.prompt, /round 1\./);
});

test('the answers of earlier rounds are kept', async (t) => {
  const w = await world(t);
  await w.round({ idea: IDEA }, ASKS);
  await w.round({ answers: ANSWERS }, { outcome: 'ok', answer: { questions: ['How often?', 'Is it shared?'], summary: null } });
  const payload = await w.round({ answers: ['Often.', 'No.'] }, GIVES);
  assert.deepEqual(payload.talk.answered, [...PAIRS, { question: 'How often?', answer: 'Often.' }, { question: 'Is it shared?', answer: 'No.' }]);
  assert.match(payload.prompt, /round 3\./);
});

test('again asks a failed round once more', async (t) => {
  const w = await world(t);
  await w.round({ idea: IDEA }, { outcome: 'error', detail: 'it took too long' });
  assert.equal((await w.view()).state, 'failed');
  const first = await w.round({ again: true }, ASKS);
  assert.deepEqual(first.talk, { idea: IDEA, answered: [] });
  assert.match(first.prompt, /round 1\./);

  await w.round({ answers: ANSWERS }, { outcome: 'error' });
  const second = await w.round({ again: true }, GIVES);
  assert.deepEqual(second.talk, { idea: IDEA, answered: PAIRS });
  assert.match(second.prompt, /round 2\./);
  assert.equal((await w.view()).state, 'summary');
  nothingStarted(w);
});

test('every refusal has its code and both wordings, and makes no job', async (t) => {
  const seen = new Set<string>();
  const check = async (w: World, body: unknown, status: number, code: string, params: WordParams = {}) => {
    await refused(w, body, status, code, params);
    seen.add(code);
  };
  const every = [{ idea: IDEA }, { answers: ANSWERS }, { again: true }];

  const w = await world(t);
  for (const body of [{}, { idea: 1 }, { idea: IDEA, again: true }, { answers: 'yes' }, { answers: [1] }, { again: false }, { other: 'x' }]) {
    await check(w, body, 400, 'start_talk_bad_request');
  }
  await check(w, { idea: ' \n ' }, 400, 'start_talk_idea_empty');
  await check(w, { idea: 'x'.repeat(MAX_IDEA + 1) }, 400, 'start_talk_idea_long', { max: MAX_IDEA });
  await check(w, { answers: ANSWERS }, 409, 'start_talk_no_question');
  await check(w, { again: true }, 409, 'start_talk_no_retry');

  // A round that waits for the machine, and then one the machine runs.
  assert.equal((await w.send({ idea: ` ${'x'.repeat(MAX_IDEA)} ` })).status, 200, 'the longest idea is taken');
  for (const body of every) await check(w, body, 409, 'start_talk_running');
  const job = w.claim();
  for (const body of every) await check(w, body, 409, 'start_talk_running');
  w.finish(job, ASKS);

  await check(w, { again: true }, 409, 'start_talk_no_retry');
  await check(w, { answers: [ANSWERS[0]] }, 400, 'start_talk_answer_count');
  await check(w, { answers: [...ANSWERS, 'more'] }, 400, 'start_talk_answer_count');
  await check(w, { answers: [ANSWERS[0], '  '] }, 400, 'start_talk_answer_empty');
  await check(w, { answers: [ANSWERS[0], 'x'.repeat(MAX_ANSWER + 1)] }, 400, 'start_talk_answer_long', { max: MAX_ANSWER });
  await w.round({ answers: [ANSWERS[0], 'x'.repeat(MAX_ANSWER)] }, GIVES);
  await check(w, { answers: ANSWERS }, 409, 'start_talk_no_question');

  w.s.db.prepare('UPDATE machine_providers SET ok=0').run();
  await check(w, { idea: IDEA }, 409, 'start_talk_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline'").run();
  await check(w, { idea: IDEA }, 409, 'start_talk_no_machine');

  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  for (const body of every) await check(w, body, 409, 'start_talk_project_ready');
  assert.equal((await w.view()).state, 'summary', 'the talk can still be read');

  assert.deepEqual([...seen].sort(), [...PROJECT_START_REFUSAL_CODES].sort());
  assertRefused(await w.s.call('GET', '/api/projects/no-such/start-talk'), 404, 'refusal_project_gone');
  assertRefused(await w.s.call('POST', '/api/projects/no-such/start-talk', { idea: IDEA }), 404, 'refusal_project_gone');
});

test('a project that is finished while the message is on its way is refused', async (t) => {
  const w = await world(t);
  const cookie = (await w.s.login()).headers.get('set-cookie')!.split(';')[0];
  const post = heldBody(w.s, 'POST', w.path, { 'content-type': 'application/json', cookie });
  await post.reading;
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  assertRefused(await post.finish(JSON.stringify({ idea: IDEA })), 409, 'start_talk_project_ready');
  assert.equal(w.jobs().length, 0);
});

const count = (w: World, table: string) => one<{ n: number }>(w.s.db, `SELECT count(*) AS n FROM ${table}`).n;
const runs = (w: World) => all(w.s.db, 'SELECT job_id, project_id, provider_id, cost_usd FROM model_runs ORDER BY rowid').map((r) => ({ ...r }));

test('Undo of the draft after a finished talk removes the project and keeps what it cost', async (t) => {
  const w = await world(t);
  await w.send({ idea: IDEA });
  const job = w.claim();
  w.spend(job, 0.02);
  w.finish(job, ASKS);
  await w.round({ answers: ANSWERS }, GIVES);

  const undone = await w.s.call('POST', `/api/undo/${w.addChange}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  for (const table of ['projects', 'loops', 'jobs']) assert.equal(count(w, table), 0, table);
  assert.deepEqual(runs(w), [{ job_id: null, project_id: null, provider_id: 'cli1', cost_usd: 0.02 }]);

  // Doing it again brings the draft back, and the talk with it.
  assert.equal((await w.s.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);
  assert.equal((await w.view()).state, 'summary');
});

test('Undo of the draft removes rounds that are queued, failed or lost', async (t) => {
  const cases: [string, (w: World) => Promise<unknown>][] = [
    ['queued', (w) => w.send({ idea: IDEA })],
    ['failed', async (w) => { await w.send({ idea: IDEA }); finishWork(w.ctx, w.machineId, w.claim().id, { error: 'it broke' }); }],
    ['lost', async (w) => { await w.send({ idea: IDEA }); w.claim(); expireLeases(w.ctx, w.ctx.now() + w.ctx.leaseMs + 1); }],
  ];
  for (const [state, make] of cases) {
    const w = await world(t);
    await make(w);
    assert.deepEqual(w.jobs().map((j) => j.state), [state]);
    const r = await w.s.call('POST', `/api/undo/${w.addChange}`);
    assert.equal(r.status, 200, `${state}: ${JSON.stringify(r.json)}`);
    assert.equal(count(w, 'projects'), 0, state);
    assert.equal(count(w, 'jobs'), 0, state);
  }
});

/** Undo of the draft is refused as work, and the project, its jobs and its costs stay as they were. */
async function assertKept(w: World, params: WordParams = { kept: 'setup' }) {
  const state = () => JSON.stringify([w.jobs(), runs(w), count(w, 'projects'), count(w, 'loops'), count(w, 'changes')]);
  const before = state();
  assertRefused(await w.s.call('POST', `/api/undo/${w.addChange}`), 409, 'project_has_work', params);
  assert.equal(state(), before);
}

test('Undo of the draft is refused while a round runs on a machine', async (t) => {
  const w = await world(t);
  await w.send({ idea: IDEA });
  const job = w.claim();
  w.spend(job, 0.02);
  w.finish(job, ASKS);
  await w.send({ answers: ANSWERS });
  w.claim();
  await assertKept(w);
});

test('Undo of the draft is still refused for a project with another kind of job', async (t) => {
  for (const [kind, payload] of [['role', { role_name: 'lead' }], ['checks', {}]] as const) {
    const w = await world(t);
    await w.send({ idea: IDEA });
    const job = w.claim();
    w.spend(job, 0.02);
    w.finish(job, ASKS);
    w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at) VALUES ('other',?,?,?,'done',1)").run(kind, w.id, JSON.stringify(payload));
    await assertKept(w, { kept: 'work' });
  }
});
