// Taking back "Add a project" and then taking that back again (writeProject in server/routes/projects.ts): the start
// talk, the reading, the looks, the mock and the promises come back as they were, and what they cost is counted once.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { createJob } from '../server/engine/jobs.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { seedPresets } from '../server/presets-seed.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const QUESTIONS = ['Who uses it?', 'On what do they use it?'];
const ANSWERS = ['Me and my family.', 'Our phones.'];
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const screen = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const LOOKS = [screen('Calm list'), screen('Big cards'), screen('Dense table')];
const MOCK = {
  css: 'body{padding:8px}',
  screens: [
    { id: 'list', title: 'Recipes', html: '<main><h1>Recipes</h1><label for="vm-go-add">Add one</label></main>' },
    { id: 'add', title: 'Add a recipe', html: '<main><div id="timer">Timer</div></main>' },
  ],
  added: [{ screen: 'add', part: 'timer', text: 'A cooking timer.' }],
};
const READING = {
  tools: 'TypeScript.', how_to_test: 'A script.', release: 'By hand.', activity: 'This week.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: ['server/auth.ts'],
};
const PROMISES = { promises: ['You can add a recipe.', 'You can see your recipes.', 'You can use a cooking timer.'], not_included: ['You cannot pay for anything.'] };

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  const ok = (r: Reply) => { assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json)); return r; };
  const undo = (change: string) => s.call('POST', `/api/undo/${change}`);
  const takeBack = async (change: string) => ok(await undo(change)).json.changeId as string;

  const project = async (repo: string) => {
    const made = ok(await s.call('POST', '/api/projects', { name: repo, repo_url: `https://example.com/me/${repo}.git` }));
    const id = made.json.id as string;
    const base = `/api/projects/${id}`;
    const post = async (path: string, body?: unknown) => ok(await s.call('POST', `${base}/${path}`, body));
    const get = async (path: string) => ok(await s.call('GET', `${base}/${path}`)).json;
    /** Claims the waiting job, reports what it cost and finishes it. */
    const answer = (a: unknown, cost: number) => {
      const job: ClaimedJob = claim()!;
      storeEvents(ctx, machineId, job.id, [{
        id: randomUUID(), kind: 'model_run',
        data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
      }]);
      finishWork(ctx, machineId, job.id, { result: { outcome: 'ok', answer: a } as JobResult });
    };
    const talk = async () => {
      await post('start-talk', { idea: IDEA });
      answer({ questions: QUESTIONS, summary: null }, 0.02);
      await post('start-talk', { answers: ANSWERS });
      answer({ questions: [], summary: SUMMARY }, 0.03);
    };
    /** Everything a setup can ask for, with a choice on the looks and on the mock and one changed promise. */
    const everything = async () => {
      await talk();
      await post('read');
      answer(READING, 0.04);
      await post('looks', {});
      answer({ looks: LOOKS }, 0.05);
      await post('looks/choose', { look: 1 });
      const look = (await post('looks/choose', { look: 0 })).headers.get('x-change-id')!;
      await post('mock', {});
      answer({ mock: MOCK }, 0.06);
      const part = (await post('mock/parts', { part: 'timer', kept: true })).headers.get('x-change-id')!;
      await post('promises', {});
      answer({ promises: PROMISES }, 0.07);
      const line = (await get('promises')).lines[0].id as string;
      const edited = ok(await s.call('PATCH', `${base}/promises/lines/${line}`, { text: 'You can write down a recipe.' })).headers.get('x-change-id')!;
      return { look, part, edited };
    };
    const views = async () => {
      const found: Record<string, unknown> = {};
      for (const path of ['start-talk', 'read', 'looks', 'mock', 'promises']) found[path] = await get(path);
      return found;
    };
    const ownJobs = () => all<Record<string, unknown>>(s.db, 'SELECT * FROM jobs WHERE project_id=? ORDER BY rowid', id);
    return { id, made: made.headers.get('x-change-id')!, post, get, answer, talk, everything, views, ownJobs };
  };
  const jobs = () => all<Record<string, unknown>>(s.db, 'SELECT * FROM jobs ORDER BY rowid');
  const runs = () => all<{ id: string; job_id: string | null; project_id: string | null; cost_usd: number }>(s.db, 'SELECT * FROM model_runs ORDER BY rowid');
  const log = () => JSON.stringify(all(s.db, 'SELECT * FROM changes ORDER BY rowid'));
  return { s, ctx, claim, undo, takeBack, project, jobs, runs, log, ...await project('recipes') };
}
type World = Awaited<ReturnType<typeof world>>;

/** Takes the new project back and then takes that back. Returns the line that would remove it once more. */
const removeAndReturn = async (w: World) => w.takeBack(await w.takeBack(w.made));
const sum = (runs: { cost_usd: number }[]) => runs.reduce((n, r) => n + r.cost_usd, 0);

test('a talk with questions, answers and a summary is the same after both Undos, its cost included', async (t) => {
  const w = await world(t);
  await w.talk();
  const before = await w.get('start-talk');
  assert.equal(before.state, 'summary');
  assert.equal(before.cost_usd, 0.05);
  await removeAndReturn(w);
  assert.deepEqual(await w.get('start-talk'), before);
});

test('the reading, looks, mock and promises come back with their jobs, runs and cost, and again the second time', async (t) => {
  const w = await world(t);
  await w.everything();
  const jobs = w.jobs(), runs = w.runs(), views = await w.views();
  assert.equal(jobs.length, 6);
  assert.equal(runs.length, 6);

  const removed = await w.takeBack(w.made);
  assert.deepEqual(w.jobs(), []);
  assert.deepEqual(w.runs().map((r) => [r.job_id, r.project_id]), runs.map(() => [null, null]));

  const again = await w.takeBack(removed);
  assert.deepEqual(w.jobs(), jobs);
  assert.deepEqual(w.runs(), runs);
  assert.equal(sum(w.runs()), sum(runs));
  assert.deepEqual(await w.views(), views);

  const down = await w.takeBack(again);
  assert.deepEqual(w.jobs(), []);
  assert.equal(sum(w.runs()), sum(runs));
  await w.takeBack(down);
  assert.deepEqual(w.jobs(), jobs);
  assert.deepEqual(w.runs(), runs);
  assert.deepEqual(await w.views(), views);
});

test('the Undo of a choice made before works again once the project is back', async (t) => {
  const w = await world(t);
  const lines = await w.everything();
  await removeAndReturn(w);
  await w.takeBack(lines.edited);
  assert.equal((await w.get('promises')).lines[0].text, PROMISES.promises[0]);
  await w.takeBack(lines.part);
  assert.equal((await w.get('mock')).added[0].kept, null);
  await w.takeBack(lines.look);
  assert.equal((await w.get('looks')).chosen, 1);
});

test('a round that waited comes back waiting, and a machine can then claim it', async (t) => {
  const w = await world(t);
  await w.post('start-talk', { idea: IDEA });
  const before = w.jobs();
  await removeAndReturn(w);
  assert.deepEqual(w.jobs(), before);
  assert.equal((await w.get('start-talk')).state, 'waiting');
  assert.equal(w.claim()?.id, before[0]!.id);
});

test('a kept copy without jobs brings back the areas and the loop', async (t) => {
  const w = await world(t);
  await w.post('read');
  w.answer(READING, 0.04);
  await w.post('read/areas');
  const rows = () => [all(w.s.db, 'SELECT * FROM sensitive_areas ORDER BY rowid'), all(w.s.db, 'SELECT * FROM loops ORDER BY rowid')];
  const before = rows();
  const removed = await w.takeBack(w.made);
  w.s.db.prepare("UPDATE changes SET before=json_remove(before, '$.jobs') WHERE table_name='project_start'").run(); // as written before
  await w.takeBack(removed);
  assert.deepEqual(rows(), before);
  assert.deepEqual(w.jobs(), []);
  assert.deepEqual(w.runs().map((r) => [r.job_id, r.project_id]), [[null, null]]);
});

test('a refused Undo leaves the jobs, the runs and the undo log as they were', async (t) => {
  const w = await world(t);
  await w.everything();
  // A job that is not part of the setup stops the removal at the very end, after the setup's jobs were taken away.
  createJob(w.s.db, { kind: 'batch', projectId: w.id, machineId: null }, 0);
  const jobs = w.jobs(), runs = w.runs(), log = w.log();
  const r = await w.undo(w.made);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'project_has_work');
  assert.deepEqual(w.jobs(), jobs);
  assert.deepEqual(w.runs(), runs);
  assert.equal(w.log(), log);
});

test("another project's jobs and runs never change", async (t) => {
  const w = await world(t);
  const other = await w.project('garden');
  await other.talk();
  const theirs = () => [other.ownJobs(), w.runs().filter((r) => r.project_id === other.id)];
  const before = theirs();
  assert.equal(before[1]!.length, 2);
  await w.talk();
  const removed = await w.takeBack(w.made);
  assert.deepEqual(theirs(), before);
  await w.takeBack(removed);
  assert.deepEqual(theirs(), before);
});
