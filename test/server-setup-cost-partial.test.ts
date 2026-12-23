// What the five setup steps answer about their cost when some of the work reported no price (a provider reached by an
// address reports tokens only): `cost_partial`, beside the sum of what was priced, and no such field otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const FOUND = { tools: 'Node.', how_to_test: 'Run the tests.', release: 'By hand.', activity: 'Busy.', checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: [] };
const look = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const MOCK = {
  css: 'body{padding:8px}',
  screens: [
    { id: 'list', title: 'Recipes', html: '<main><h1>Recipes</h1><label for="vm-go-add">Add one</label></main>' },
    { id: 'add', title: 'Add a recipe', html: '<main><div id="timer">Timer</div></main>' },
  ],
  added: [{ screen: 'add', part: 'timer', text: 'A cooking timer.' }],
};

const STEPS = ['start-talk', 'read', 'looks', 'mock', 'promises'] as const;
type Step = (typeof STEPS)[number];
const ANSWERS: Record<Step, unknown> = {
  'start-talk': { questions: [], summary: SUMMARY }, read: FOUND, looks: { looks: [look('Calm list'), look('Big cards'), look('Dense table')] },
  mock: { mock: MOCK }, promises: { promises: { promises: ['You can add a recipe.'], not_included: ['You cannot pay in the app.'] } },
};

/** What one run reported: a price (null for none) and the tokens it used each way. */
type Run = [cost: number | null, tokens: number];
type Runs = Partial<Record<Step, Run[]>>;
const PRICED: Run = [0.04, 1];
const UNPRICED: Run = [null, 500];

/** A logged-in owner and a ready machine with a working AI provider. `project` goes through all five steps of a new one. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const report = (job: ClaimedJob, [cost, tokens]: Run) => storeEvents(ctx, machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: tokens, tokens_out: tokens, tokens_cache: null, state: 'ok' },
  }]);
  let made = 0;
  const project = async (runs: Runs) => {
    const added = await s.call('POST', '/api/projects', { repo_url: `https://example.com/me/recipes${++made}.git` });
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const path = `/api/projects/${added.json.id as string}`;
    const post = async (url: string, body?: unknown) => {
      const r = await s.call('POST', `${path}/${url}`, body);
      assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.json)}`);
    };
    const run = async (step: Step, body?: unknown) => {
      await post(step, body);
      const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
      for (const reported of runs[step] ?? []) report(job, reported);
      finishWork(ctx, machineId, job.id, { result: { outcome: 'ok', answer: ANSWERS[step] } as JobResult });
    };
    await run('start-talk', { idea: 'A place for my recipes' });
    await run('read');
    await run('looks', {});
    await post('looks/choose', { look: 0 });
    await run('mock', {});
    await post('mock/parts', { part: 'timer', kept: true });
    await run('promises', {});
    return async (step: Step) => (await s.call('GET', `${path}/${step}`)).json as { cost_usd: number; cost_partial?: true };
  };
  return { project };
}

const each = (runs: Run[]): Runs => Object.fromEntries(STEPS.map((step) => [step, runs]));

test('a priced and an unpriced run give the priced sum and say that it is partial', async (t) => {
  const view = await (await world(t)).project(each([PRICED, UNPRICED]));
  for (const step of STEPS) {
    const { cost_usd, cost_partial } = await view(step);
    assert.deepEqual([cost_usd, cost_partial], [0.04, true], step);
  }
});

for (const [name, runs, usd] of [
  ['only priced runs', [PRICED, PRICED], 0.08],
  ['no runs', [], 0],
  ['an unpriced run without tokens', [PRICED, [null, 0]], 0.04],
] satisfies [string, Run[], number][]) {
  test(`${name}: no step says the sum is partial`, async (t) => {
    const view = await (await world(t)).project(each(runs));
    for (const step of STEPS) {
      const answer = await view(step);
      assert.equal(answer.cost_usd, usd, step);
      assert.ok(!('cost_partial' in answer), step);
    }
  });
}

for (const unpriced of STEPS) {
  test(`an unpriced run of ${unpriced} marks that step only, and not that step of another project`, async (t) => {
    const w = await world(t);
    const other = await w.project(each([PRICED]));
    const view = await w.project({ ...each([PRICED]), [unpriced]: [UNPRICED] });
    for (const step of STEPS) {
      assert.equal((await view(step)).cost_partial, step === unpriced ? true : undefined, step);
      assert.ok(!('cost_partial' in await other(step)), `other project: ${step}`);
    }
  });
}
