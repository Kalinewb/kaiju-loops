// Going back while a project is set up (server/routes/project-back.ts): when drawing the example screens, making the mock
// or writing the promises again waits or has failed, the finished one from before is shown again. Nothing that ran is
// deleted, its cost still counts, and no job, task, attempt or undo line is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { StreamMessage } from '../shared/api.ts';
import type { PromiseLine } from '../shared/promise-list.ts';
import type { ClaimedJob, JobResult, MockPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const look = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const MOCK = {
  css: 'body{padding:8px}',
  screens: [
    { id: 'list', title: 'Recipes', html: '<main><h1>Recipes</h1><label for="vm-go-add">Add one</label></main>' },
    { id: 'add', title: 'Add a recipe', html: '<main><div id="timer">Timer</div><div id="share">Share</div></main>' },
  ],
  added: [{ screen: 'add', part: 'timer', text: 'A cooking timer.' }, { screen: 'add', part: 'share', text: 'A share button.' }],
};

type Step = 'looks' | 'mock' | 'promises';
const STEPS: Step[] = ['looks', 'mock', 'promises'];
/** An answer of each step that passes its check, and one that does not. */
const GOOD: Record<Step, JobResult> = {
  looks: { outcome: 'ok', answer: { looks: [look('Calm list'), look('Big cards'), look('Dense table')] } },
  mock: { outcome: 'ok', answer: { mock: MOCK } },
  promises: { outcome: 'ok', answer: { promises: { promises: ['You can add a recipe.', 'You can see your recipes.', 'You can use a cooking timer.'], not_included: ['You cannot pay for anything in the app.'] } } },
};
const BAD: JobResult = { outcome: 'ok', answer: { nothing: true } };
const limit = (): JobResult => ({ outcome: 'limit', limit: { window: 'five_hour', resets_at: Date.now() + 3_600_000, tech: 'limit' } });

/** A logged-in owner, a ready machine with a working AI provider, and a draft project with nothing asked yet. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const post = async (url: string, body?: unknown) => {
    const r = await s.call('POST', `/api/projects/${id}/${url}`, body);
    assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.json)}`);
    return r;
  };
  const view = async (url: Step | 'confirm') => (await s.call('GET', `/api/projects/${id}/${url}`)).json;
  const back = (step: Step) => s.call('POST', `/api/projects/${id}/${step}/back`);
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  const spend = (job: ClaimedJob, cost: number) => storeEvents(ctx, machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  /** An ask that is taken, then its job claimed. */
  const taken = async (step: Step) => {
    assert.equal((await post(step, {})).json.state, 'waiting');
    return claim()!;
  };
  const answer = async (step: Step, result: JobResult = GOOD[step], cost = 0) => {
    const job = await taken(step);
    if (cost) spend(job, cost);
    finish(job, result);
    return job;
  };
  /** Takes the job and lets its lease run out. The machine wakes again afterwards. */
  const lose = async (step: Step, cost = 0) => {
    const job = await taken(step);
    if (cost) spend(job, cost);
    expireLeases(ctx, ctx.now() + ctx.leaseMs + 1);
    s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(machineId);
  };
  const talk = async (idea = 'A place for my recipes') => {
    await post('start-talk', { idea });
    finish(claim()!, { outcome: 'ok', answer: { questions: [], summary: SUMMARY } });
  };
  const choose = (part: string, kept: boolean | null) => post('mock/parts', { part, kept });
  /** Everything up to and with a finished answer of this step. */
  const done = async (step: Step, cost = 0) => {
    await talk();
    await answer('looks', GOOD.looks, step === 'looks' ? cost : 0);
    if (step === 'looks') return;
    await post('looks/choose', { look: 0 });
    await answer('mock', GOOD.mock, step === 'mock' ? cost : 0);
    if (step === 'mock') return;
    await choose('timer', true);
    await choose('share', false);
    await answer('promises', GOOD.promises, cost);
  };
  const jobs = (step?: Step) => all<{ id: string; state: string; payload: string }>(s.db,
    `SELECT id, state, payload FROM jobs ${step ? `WHERE json_extract(payload,'$.role_name')='${step}'` : ''} ORDER BY rowid`);
  return { s, ctx, id, machineId, post, view, back, claim, finish, spend, taken, answer, lose, talk, choose, done, jobs };
}
type World = Awaited<ReturnType<typeof world>>;

/** The answer refuses with this code and its two wordings. */
function assertRefused(r: Reply, status: number, code: Parameters<typeof words>[0]) {
  const w = words(code);
  assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
  assert.deepEqual([r.json.code, r.json.tech, r.json.error], [code, w.tech, w.plain]);
  assert.notEqual(r.json.tech, r.json.error, code);
}

/** What going back must not add to, and what a refusal must leave as it was. */
const state = (w: World) => JSON.stringify([w.jobs(), ...['changes', 'tasks', 'attempts'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`))]);

async function refusedAndUnchanged(w: World, step: Step, status: number, code: Parameters<typeof words>[0]) {
  const before = state(w);
  assertRefused(await w.back(step), status, code);
  assert.equal(state(w), before, `${step}: ${code}`);
}

/** Goes back and gives what the step shows then, which reading it again shows too. */
async function goBack(w: World, step: Step) {
  const r = await w.back(step);
  assert.equal(r.status, 200, `${step}: ${JSON.stringify(r.json)}`);
  assert.deepEqual(await w.view(step), r.json);
  return r.json;
}

for (const step of STEPS) {
  test(`${step}: after a usage limit, a lost job or an unusable answer the finished one comes back`, async (t) => {
    const w = await world(t);
    await w.done(step, 0.5);
    const before = await w.view(step);
    assert.deepEqual([before.state, before.cost_usd, 'back' in before], ['done', 0.5, false]);

    const ways: [string, () => Promise<unknown>][] = [
      [`${step}_limit`, () => w.answer(step, limit(), 0.25)],
      [`${step}_lost`, () => w.lose(step, 0.25)],
      [`${step}_unreadable`, () => w.answer(step, BAD, 0.25)],
    ];
    let cost = 0.5;
    for (const [code, fail] of ways) {
      await fail();
      cost += 0.25;
      const failed = await w.view(step);
      assert.deepEqual([failed.state, failed.failure.code, failed.back], ['failed', code, true]);
      const ran = w.jobs(step).map((j) => j.id);
      assert.deepEqual(await goBack(w, step), { ...before, cost_usd: cost }, code);
      assert.deepEqual(w.jobs(step).map((j) => j.id), ran, 'no job that ran is deleted');
    }
  });

  test(`${step}: a job that waits is deleted by going back and never handed out; one step back passes two failures`, async (t) => {
    const w = await world(t);
    await w.done(step);
    const before = await w.view(step);
    await w.answer(step, limit());
    await w.answer(step, limit());
    assert.deepEqual(await goBack(w, step), before);

    await w.answer(step, limit());
    const ran = w.jobs(step).map((j) => j.id);
    const waiting = (await w.post(step, {})).json;
    assert.deepEqual([waiting.state, waiting.back], ['waiting', true]);
    assert.deepEqual(await goBack(w, step), before);
    assert.deepEqual(w.jobs(step).map((j) => j.id), ran);
    assert.equal(w.claim(), null);
  });

  test(`${step}: there is nothing to go back to before a first job is finished, nor from a finished one`, async (t) => {
    const w = await world(t);
    await w.talk();
    if (step !== 'looks') {
      await w.answer('looks');
      await w.post('looks/choose', { look: 0 });
    }
    if (step === 'promises') {
      await w.answer('mock');
      await w.choose('timer', true);
      await w.choose('share', false);
    }
    assert.equal('back' in await w.view(step), false);
    await refusedAndUnchanged(w, step, 409, 'setup_nothing_before');

    await w.answer(step, limit());
    const failed = await w.view(step);
    assert.deepEqual([failed.state, 'back' in failed], ['failed', false]);
    await refusedAndUnchanged(w, step, 409, 'setup_nothing_before');

    await w.answer(step);
    assert.equal('back' in await w.view(step), false);
    await refusedAndUnchanged(w, step, 409, 'setup_nothing_before');
  });

  test(`${step}: refused while a computer works on it, and once the project is set up`, async (t) => {
    const w = await world(t);
    await w.done(step);
    await w.answer(step, limit());
    w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
    assert.equal('back' in await w.view(step), false);
    await refusedAndUnchanged(w, step, 409, `${step}_project_ready`);

    w.s.db.prepare("UPDATE projects SET setup_state='setting_up' WHERE id=?").run(w.id);
    await w.taken(step);
    assert.equal('back' in await w.view(step), false);
    await refusedAndUnchanged(w, step, 409, `${step}_running`);

    const before = state(w);
    assertRefused(await w.s.call('POST', `/api/projects/no-such/${step}/back`), 404, 'refusal_project_gone');
    assert.equal(state(w), before);
  });

  test(`${step}: going back makes no job, task, attempt or undo line, and tells the screens`, async (t) => {
    const w = await world(t);
    await w.done(step);
    await w.answer(step, limit());
    const count = () => ['jobs', 'changes', 'tasks', 'attempts'].map((table) => one<{ n: number }>(w.s.db, `SELECT count(*) AS n FROM ${table}`).n);
    const before = count();
    const topics: string[] = [];
    const publish = w.s.hub.publish.bind(w.s.hub);
    w.s.hub.publish = (m: StreamMessage) => { topics.push(m.topic); return publish(m); };
    const r = await w.back(step);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.headers.get('x-change-id'), null);
    assert.deepEqual(count(), before);
    assert.deepEqual(topics, ['loops']);
  });
}

test('a failed drawing hides the look, the mock and the promises, and going back brings all of them back as they were', async (t) => {
  const w = await world(t);
  await w.done('promises');
  const [first] = (await w.view('promises')).lines as PromiseLine[];
  const edited = await w.s.call('PATCH', `/api/projects/${w.id}/promises/lines/${first!.id}`, { text: 'You can add a recipe with a photo.' });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  const seen = async () => [await w.view('looks'), await w.view('mock'), await w.view('promises'), await w.view('confirm')] as const;
  const before = await seen();
  assert.deepEqual([before[0].chosen, before[1].added.map((a: { kept: boolean }) => a.kept), before[2].outdated, before[3].state], [0, [true, false], false, 'ready']);

  await w.answer('looks', limit());
  const [looks, mock, promises, confirm] = await seen();
  assert.deepEqual([looks.state, looks.back, looks.chosen], ['failed', true, null]);
  assert.deepEqual([mock.state, mock.page, 'back' in mock], ['none', null, false]);
  assert.deepEqual([promises.outdated, 'back' in promises], [true, false]);
  assert.equal(confirm.state, 'not_ready');

  await goBack(w, 'looks');
  assert.deepEqual(await seen(), before);
  assert.equal((await w.view('promises')).lines[0].text, 'You can add a recipe with a photo.');
  // The change of the line made before the failed drawing can still be taken back.
  assert.equal((await w.s.call('POST', `/api/undo/${edited.headers.get('x-change-id')}`)).status, 200);
});

test('after going back, a part of the mock can be changed and undone, and the next mock is told the same as before', async (t) => {
  const w = await world(t);
  await w.done('mock');
  await w.choose('timer', true);
  const removal = (await w.choose('share', false)).headers.get('x-change-id')!;
  const before = await w.view('mock');

  const failed = (await w.answer('mock', limit())).payload as unknown as MockPayload & { kept: string[]; removed: string[] };
  assert.deepEqual([failed.kept, failed.removed], [['A cooking timer.'], ['A share button.']]);
  await goBack(w, 'mock');

  const kept = async () => (await w.view('mock')).added.map((a: { kept: boolean | null }) => a.kept);
  const change = (await w.choose('share', true)).headers.get('x-change-id')!;
  assert.deepEqual(await kept(), [true, true]);
  assert.equal((await w.s.call('POST', `/api/undo/${change}`)).status, 200);
  assert.deepEqual(await w.view('mock'), before);
  // So can a choice made before the failed try.
  const undone = await w.s.call('POST', `/api/undo/${removal}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await kept(), [true, null]);
  assert.equal((await w.s.call('POST', `/api/undo/${undone.json.changeId}`)).status, 200);

  const again = (await w.taken('mock')).payload as unknown as typeof failed;
  assert.deepEqual([again.prompt, again.kept, again.removed], [failed.prompt, failed.kept, failed.removed]);
});

test('a mock of another look is not gone back to', async (t) => {
  const w = await world(t);
  await w.done('mock');
  await w.post('looks/choose', { look: 1 });
  await w.answer('mock', limit());
  const failed = await w.view('mock');
  assert.deepEqual([failed.state, 'back' in failed], ['failed', false]);
  await refusedAndUnchanged(w, 'mock', 409, 'setup_nothing_before');
});

test('example screens of an earlier round of the start talk are not gone back to', async (t) => {
  const w = await world(t);
  await w.done('looks');
  await w.talk('A place for my books');
  await w.answer('looks', limit());
  const failed = await w.view('looks');
  assert.deepEqual([failed.state, 'back' in failed], ['failed', false]);
  await refusedAndUnchanged(w, 'looks', 409, 'setup_nothing_before');
});

test('the refusal says it in plain words', () => {
  assert.equal(words('setup_nothing_before').plain, 'There is no earlier one to go back to. Nothing was changed.');
});
