// Trying the mock through the app (server/routes/project-mock.ts): once a look is chosen the owner asks, one computer makes a
// clickable mock in that look, and what the owner keeps or removes of the things it added is kept with one undo line each.
// Nothing is built: no loop runs, and no attempt or repository job is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { MOCK_MAX_SECONDS, MOCK_MAX_USD } from '../server/engine/mock-job.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { MOCK_SCHEMA, mockPrompt } from '../server/engine/roles/mock.ts';
import { PROJECT_MOCK_REFUSAL_CODES } from '../server/routes/project-mock.ts';
import type { StreamMessage } from '../shared/api.ts';
import { lockedMock } from '../shared/locked-mock.ts';
import type { ClaimedJob, JobResult, MockPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const look = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const LOOKS = [look('Calm list'), look('Big cards'), look('Dense table')];

const MOCK = {
  css: 'body{padding:8px}',
  screens: [
    { id: 'list', title: 'Recipes', html: '<main><h1>Recipes</h1><label for="vm-go-add">Add one</label></main>' },
    { id: 'add', title: 'Add a recipe', html: '<main><div id="timer">Timer</div><div id="share">Share</div></main>' },
  ],
  added: [{ screen: 'add', part: 'timer', text: 'A cooking timer.' }, { screen: 'add', part: 'share', text: 'A share button.' }],
};
const GOOD: JobResult = { outcome: 'ok', answer: { mock: MOCK } };
const SCREENS = [{ id: 'list', title: 'Recipes' }, { id: 'add', title: 'Add a recipe' }];
const page = (removed: string[] = [], kept: string[] = []) => lockedMock({ title: SUMMARY.name, mock: MOCK, removed, kept });
const added = (timer: boolean | null = null, share: boolean | null = null) => [{ ...MOCK.added[0], kept: timer }, { ...MOCK.added[1], kept: share }];
/** Something a model or a machine wrote: it may show in a technical text, never in a plain one. */
const THEIRS = 'zebra-text /srv/secret';

/** A logged-in owner, a ready machine with a working AI provider, and a draft project with three looks, the first chosen. */
async function world(t: test.TestContext, { chosen = true } = {}) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const made = await s.call('POST', '/api/projects', {});
  const id = made.json.id as string;
  const addChange = made.headers.get('x-change-id')!;
  const path = `/api/projects/${id}/mock`;
  const ask = (body: unknown = {}) => s.call('POST', path, body);
  const keep = (part: unknown, kept: unknown) => s.call('POST', `${path}/parts`, { part, kept });
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const view = async () => (await s.call('GET', path)).json;
  const jobs = () => all<{ id: string; state: string; machine_id: string }>(s.db,
    "SELECT id, state, machine_id FROM jobs WHERE json_extract(payload,'$.role_name')='mock' ORDER BY rowid");
  const claim = (machine = machineId) => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** An ask that is taken, then its job claimed. */
  const taken = async () => {
    const r = await ask();
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.state, 'waiting');
    return claim()!;
  };
  /** A mock made and answered. */
  const make = async (result: JobResult = GOOD) => {
    const job = await taken();
    finish(job, result);
    return job.payload as unknown as MockPayload;
  };
  /** One round of the start talk, asked, claimed and answered. */
  const talk = async (idea = IDEA) => {
    const r = await s.call('POST', `/api/projects/${id}/start-talk`, { idea });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    finish(claim()!, { outcome: 'ok', answer: { questions: [], summary: SUMMARY } });
  };
  /** Three looks drawn from the summary, none chosen. */
  const draw = async () => {
    const r = await s.call('POST', `/api/projects/${id}/looks`, {});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    finish(claim()!, { outcome: 'ok', answer: { looks: LOOKS } });
  };
  const choose = async (place: number | null) => {
    const r = await s.call('POST', `/api/projects/${id}/looks/choose`, { look: place });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const spend = (job: ClaimedJob, cost: number, kind = 'claude-code') => storeEvents(ctx, machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: kind, model_id: 'm-standard', effort: 'medium', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  const changes = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  await talk();
  await draw();
  if (chosen) await choose(0);
  return { s, ctx, machineId, id, addChange, path, ask, keep, undo, view, jobs, claim, finish, taken, make, talk, draw, choose, spend, changes };
}
type World = Awaited<ReturnType<typeof world>>;

/** The answer refuses with this code and its two wordings. */
function assertRefused(r: Reply, status: number, code: string, params: WordParams = {}) {
  const w = words(code, params);
  assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech, code);
  assert.equal(r.json.error, w.plain, code);
  assert.notEqual(r.json.tech, r.json.error, code);
}

/** Everything the owner set up, and everything building would make, which a mock must not touch. */
const untouched = (w: World) => JSON.stringify([
  ...['projects', 'loops', 'goals', 'tasks', 'attempts', 'people', 'sensitive_areas', 'assign_rules', 'changes']
    .map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`)),
  all(w.s.db, "SELECT id FROM jobs WHERE kind <> 'role' ORDER BY rowid"),
]);

/** The data the model is given: the last line of its prompt. */
const promptData = (p: MockPayload) => JSON.parse(p.prompt.split('\n').at(-1)!);

test('once a look is chosen an ask queues one job, a machine claims it with its provider, and the mock is shown with its cost', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.view(), { can_make: true, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0 });
  const before = untouched(w);

  const asked = await w.ask();
  assert.equal(asked.status, 200, JSON.stringify(asked.json));
  assert.deepEqual(asked.json, { can_make: true, state: 'waiting', page: null, screens: [], added: [], failure: null, cost_usd: 0, wait: words('mock_wait_pickup') });
  assert.equal(w.jobs().length, 1);

  const job = w.claim()!;
  const { key, name } = one<{ key: string; name: string }>(w.s.db, 'SELECT key, name FROM projects WHERE id=?', w.id);
  const ids = (role: string) => one<{ id: string }>(w.s.db, "SELECT id FROM jobs WHERE json_extract(payload,'$.role_name')=?", role).id;
  assert.deepEqual(job.payload as unknown, {
    kind: 'role', role_name: 'mock', person_id: null, provider_id: 'cli1',
    project: { id: w.id, key, name, repo_url: null, main_branch: 'main' },
    prompt: mockPrompt({ idea: IDEA, answered: [], summary: SUMMARY, look: LOOKS[0]!, kept: [], removed: [] }), schema: MOCK_SCHEMA,
    role: { provider_kind: 'claude-code', model: null, tier: 'standard', effort: 'medium' },
    max_seconds: MOCK_MAX_SECONDS, max_usd: MOCK_MAX_USD,
    talk_job: ids('start'), looks_job: ids('looks'), look: 0, kept: [], removed: [], choices: {},
  });
  assert.deepEqual([MOCK_MAX_SECONDS, MOCK_MAX_USD], [600, 2]);
  assert.equal((await w.view()).state, 'making');

  w.spend(job, 0.3);
  w.finish(job, GOOD);
  assert.deepEqual(await w.view(), { can_make: true, state: 'done', page: page(), screens: SCREENS, added: added(), failure: null, cost_usd: 0.3 });
  assert.equal(w.claim(), null, 'nothing else was started');
  assert.equal(untouched(w), before, 'no loop, attempt or repository job was made, and nothing was filled in');
  assert.equal(one<{ state: string }>(w.s.db, 'SELECT state FROM loops WHERE project_id=?', w.id).state, 'setting_up');

  const again = await w.taken();
  w.spend(again, 0.2);
  w.finish(again, GOOD);
  assert.equal((await w.view()).cost_usd, 0.5);
});

test('nothing can be made before a look is chosen', async (t) => {
  const w = await world(t, { chosen: false });
  assert.equal((await w.view()).can_make, false);
  assertRefused(await w.ask(), 409, 'mock_no_look');
  assert.equal(w.jobs().length, 0);
  await w.choose(1);
  assert.equal((await w.view()).can_make, true);
  assert.equal(promptData((await w.make())).look.name, 'Big cards');
});

test('the job goes only to a real machine with a working provider', async (t) => {
  const w = await world(t);
  w.s.db.prepare("INSERT INTO machines (id, name, state, engineer_slots) VALUES ('sample-laptop','Sample laptop','ready',3)").run();
  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES ('sample-laptop','cli1',1)").run();
  w.s.db.prepare("UPDATE projects SET machine_id='sample-laptop' WHERE id=?").run(w.id);

  w.s.db.prepare("UPDATE machine_providers SET ok=0 WHERE machine_id=?").run(w.machineId);
  assertRefused(await w.ask(), 409, 'mock_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline' WHERE id=?").run(w.machineId);
  assertRefused(await w.ask(), 409, 'mock_no_machine');
  assert.equal(w.jobs().length, 0);

  w.s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(w.machineId);
  w.s.db.prepare("UPDATE machine_providers SET ok=1 WHERE machine_id=?").run(w.machineId);
  assert.equal((await w.ask()).status, 200);
  assert.deepEqual(w.jobs().map((j) => j.machine_id), [w.machineId]);
  assert.equal(w.claim('sample-laptop'), null);
});

test('the run is kept under the provider the payload names, and an address provider is handed its key and its standard model', async (t) => {
  const w = await world(t);
  const job = await w.taken();
  w.s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('other','openai-compat','Other',1)").run();
  w.spend(job, 0.01, 'openai-compat');
  assert.deepEqual(all<{ provider_id: string }>(w.s.db, 'SELECT provider_id FROM model_runs').map((r) => r.provider_id), ['cli1']);

  const api = await world(t);
  api.s.db.prepare('DELETE FROM machine_providers').run();
  api.s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES ('api','openai-compat','api','http://127.0.0.1:1111/api',?,1)")
    .run(JSON.stringify([{ id: 'm-small', tier: 'small' }, { id: 'm-standard', tier: 'standard' }]));
  saveProviderKey(api.s.dir, 'api', 'not-a-real-key');
  const handed = await api.taken();
  const payload = handed.payload as unknown as MockPayload;
  assert.equal(payload.provider_id, 'api');
  assert.equal(payload.role.model, 'm-standard');
  assert.deepEqual(handed.connection, { base_url: 'http://127.0.0.1:1111/api', api_key: 'not-a-real-key' });
});

test('an answer that fails the check, or none at all, gives "failed" with both wordings and never a page', async (t) => {
  const report = (result: JobResult) => async (w: World) => { w.finish(await w.taken(), result); };
  const withScript = { ...MOCK, screens: [{ ...MOCK.screens[0], html: `<main><script>${THEIRS}</script></main>` }, MOCK.screens[1]] };
  const cases: [string, (w: World) => Promise<unknown>][] = [
    ['mock_unreadable', report({ outcome: 'ok', answer: { mock: withScript } })],
    ['mock_unreadable', report({ outcome: 'ok', answer: { mock: MOCK, extra: THEIRS } })],
    ['mock_failed', async (w) => finishWork(w.ctx, w.machineId, (await w.taken()).id, { error: THEIRS })],
    ['mock_failed', report({ outcome: 'error', detail: THEIRS })],
    ['mock_machine', report({ outcome: 'env_failed', detail: THEIRS })],
    ['mock_limit', report({ outcome: 'limit', limit: { window: 'five_hour', resets_at: Date.now() + 3_600_000, tech: THEIRS } })],
    ['mock_lost', async (w) => { await w.taken(); expireLeases(w.ctx, w.ctx.now() + w.ctx.leaseMs + 1); }],
  ];
  for (const [code, fail] of cases) {
    const w = await world(t);
    await fail(w);
    const seen = await w.view();
    assert.equal(seen.state, 'failed', code);
    assert.equal(seen.page, null, code);
    assert.deepEqual([seen.screens, seen.added], [[], []], code);
    assert.equal(seen.failure.code, code);
    assert.ok(seen.failure.tech && seen.failure.plain && seen.failure.tech !== seen.failure.plain, code);
    assert.ok(!/zebra|secret|five_hour|script/.test(seen.failure.plain), `${code}: ${seen.failure.plain}`);
    assertRefused(await w.keep('timer', true), 409, 'mock_not_done');
    // After a failure, asking again makes a new job. A lost lease left the machine asleep: it wakes.
    w.s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(w.machineId);
    const again = await w.ask();
    assert.equal(again.json.state, 'waiting', `${code}: ${JSON.stringify(again.json)}`);
  }
});

test('Keep and Remove change the page, have one undo line each, and are undone by Undo', async (t) => {
  const w = await world(t);
  await w.make();
  const lines = w.changes();
  const topics: string[] = [];
  const publish = w.s.hub.publish.bind(w.s.hub);
  w.s.hub.publish = (m: StreamMessage) => { topics.push(m.topic); return publish(m); };
  const now = async () => { const v = await w.view(); return [v.added, v.page]; };

  const removed = await w.keep('timer', false);
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  const removal = removed.headers.get('x-change-id')!;
  assert.deepEqual(removed.json, { changeId: removal, note: words('mock_part_removed', { part: 'timer' }) });
  assert.deepEqual(topics, ['loops']);
  assert.deepEqual(await now(), [added(false), page(['timer'])]);
  assert.notEqual(page(['timer']), page());

  const kept = await w.keep('share', true);
  assert.deepEqual(kept.json.note, words('mock_part_kept', { part: 'share' }));
  assert.deepEqual(await now(), [added(false, true), page(['timer'], ['share'])]);

  // Keeping what was removed brings it back.
  const back = await w.keep('timer', true);
  assert.deepEqual(await now(), [added(true, true), page([], ['timer', 'share'])]);
  const cleared = await w.keep('timer', null);
  assert.deepEqual(cleared.json.note, words('mock_part_cleared', { part: 'timer' }));
  assert.deepEqual(await now(), [added(null, true), page([], ['share'])]);
  assert.equal(w.changes(), lines + 4);

  const told = topics.length;
  const same = await w.keep('timer', null);
  assert.deepEqual(same.json, { changeId: null, note: words('mock_part_same') });
  assert.equal(same.headers.get('x-change-id'), null);
  assert.equal(w.changes(), lines + 4);
  assert.equal(topics.length, told);

  assert.equal((await w.undo(cleared.headers.get('x-change-id')!)).status, 200);
  assert.deepEqual(await now(), [added(true, true), page([], ['timer', 'share'])]);
  const undone = await w.undo(back.headers.get('x-change-id')!);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await now(), [added(false, true), page(['timer'], ['share'])]);
  assert.equal(topics.at(-1), 'loops');
  // Undo of the Undo.
  assert.equal((await w.undo(undone.json.changeId)).status, 200);
  assert.deepEqual(await now(), [added(true, true), page([], ['timer', 'share'])]);
  assertRefused(await w.undo(removal), 409, 'undo_changed_since', { table: 'start_mock' });

  // A choice on one part is undone without touching the choice on another.
  assert.equal((await w.undo(kept.headers.get('x-change-id')!)).status, 200);
  assert.deepEqual(await now(), [added(true, null), page([], ['timer'])]);
});

test('every refusal has its status, code and both wordings, and changes nothing', async (t) => {
  const seen = new Set<string>();
  const check = async (w: World, send: () => Promise<Reply>, status: number, code: string) => {
    const state = () => JSON.stringify([all(w.s.db, 'SELECT id, state, payload FROM jobs ORDER BY rowid'), w.changes()]);
    const before = state();
    assertRefused(await send(), status, code);
    assert.equal(state(), before, code);
    seen.add(code);
  };

  const bare = await world(t, { chosen: false });
  await check(bare, () => bare.ask(), 409, 'mock_no_look');
  await check(bare, () => bare.keep('timer', true), 409, 'mock_not_done');
  assertRefused(await bare.s.call('GET', '/api/projects/no-such/mock'), 404, 'refusal_project_gone');
  assertRefused(await bare.s.call('POST', '/api/projects/no-such/mock', {}), 404, 'refusal_project_gone');
  assertRefused(await bare.s.call('POST', '/api/projects/no-such/mock/parts', { part: 'timer', kept: true }), 404, 'refusal_project_gone');

  const w = await world(t);
  await check(w, () => w.ask({ other: 1 }), 400, 'mock_bad_request');
  await w.make();
  for (const body of [{}, { part: 'timer' }, { kept: true }, { part: 1, kept: true }, { part: 'timer', kept: 'yes' }, { part: 'timer', kept: true, other: 1 }]) {
    await check(w, () => w.s.call('POST', `${w.path}/parts`, body), 400, 'mock_bad_request');
  }
  for (const part of ['nothing', 'vm-go-add', 'constructor', '__proto__', '']) await check(w, () => w.keep(part, false), 404, 'mock_no_part');

  w.s.db.prepare('UPDATE machine_providers SET ok=0').run();
  await check(w, () => w.ask(), 409, 'mock_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline'").run();
  await check(w, () => w.ask(), 409, 'mock_no_machine');
  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  w.s.db.prepare('UPDATE machine_providers SET ok=1').run();

  await w.taken();
  await check(w, () => w.ask(), 409, 'mock_running');
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  await check(w, () => w.ask(), 409, 'mock_project_ready');
  await check(w, () => w.keep('timer', true), 409, 'mock_project_ready');
  assert.equal((await w.view()).can_make, false);

  assert.deepEqual([...seen].sort(), [...PROJECT_MOCK_REFUSAL_CODES].sort());
});

test('a mock for an older look reads as none, and a waiting one is not handed out', async (t) => {
  const w = await world(t);
  await w.make();
  assert.equal((await w.view()).state, 'done');
  const none = { can_make: true, state: 'none', page: null, screens: [], added: [], failure: null, cost_usd: 0 };

  // Another of the drawn looks.
  await w.choose(1);
  assert.deepEqual(await w.view(), none);
  assertRefused(await w.keep('timer', false), 409, 'mock_not_done');
  await w.choose(0);
  assert.equal((await w.view()).state, 'done');

  // A waiting mock of a look that is no longer chosen is not paid for.
  assert.equal((await w.ask()).status, 200);
  await w.choose(2);
  assert.equal(w.claim(), null);
  assert.deepEqual(await w.view(), none);

  // New screens drawn, and the same place chosen among them.
  await w.choose(0);
  await w.make();
  await w.draw();
  await w.choose(0);
  assert.deepEqual(await w.view(), none);

  // A new round of the start talk.
  await w.make();
  await w.talk('A list of chores');
  assert.deepEqual(await w.view(), { ...none, can_make: false });
});

test('what was kept and removed so far is in the next prompts of the same round, and of no other', async (t) => {
  const w = await world(t);
  await w.make();
  await w.keep('timer', false);
  await w.keep('share', true);

  const only = { ...MOCK, added: [] };
  const second = await w.make({ outcome: 'ok', answer: { mock: only } });
  assert.deepEqual([promptData(second).kept, promptData(second).removed], [['A share button.'], ['A cooking timer.']]);
  // A failed try and another look do not lose them.
  await w.make({ outcome: 'error' });
  await w.choose(1);
  const third = await w.make();
  assert.deepEqual([promptData(third).kept, promptData(third).removed], [['A share button.'], ['A cooking timer.']]);
  // A later choice on the same thing is the one that counts.
  await w.keep('timer', true);
  const fourth = await w.make();
  assert.deepEqual([promptData(fourth).kept, promptData(fourth).removed], [['A share button.', 'A cooking timer.'], []]);

  await w.talk('A list of chores');
  await w.draw();
  await w.choose(0);
  const fresh = await w.make();
  assert.deepEqual([promptData(fresh).kept, promptData(fresh).removed], [[], []]);
});

test('a choice on an earlier mock cannot be undone once a newer one is asked for', async (t) => {
  const w = await world(t);
  await w.make();
  const change = (await w.keep('timer', false)).headers.get('x-change-id')!;
  assert.equal((await w.ask()).status, 200);
  assertRefused(await w.undo(change), 409, 'undo_changed_since', { table: 'start_mock' });
});

test('a queued job says why it waits, and asking again leaves one job', async (t) => {
  const w = await world(t);
  const wait = async () => (await w.view()).wait.code;
  await w.ask();
  assert.equal(await wait(), 'mock_wait_pickup');
  w.s.db.prepare('UPDATE machines SET engineer_slots=0').run();
  assert.equal(await wait(), 'mock_wait_slots');
  w.s.db.prepare("UPDATE machines SET engineer_slots=3, state='asleep'").run();
  assert.equal(await wait(), 'mock_wait_machine');

  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  const [first] = w.jobs();
  assert.equal((await w.ask()).status, 200);
  assert.deepEqual(w.jobs().map((j) => j.state), ['queued']);
  assert.notEqual(w.jobs()[0]!.id, first!.id);
});

test('after the setup is finished a queued job is not handed out', async (t) => {
  const w = await world(t);
  await w.ask();
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  assert.equal(w.claim(), null);
  assert.deepEqual(w.jobs().map((j) => j.state), ['queued']);
});

test('the end and the loss of a mock job each tell the screens', async (t) => {
  const w = await world(t);
  const topics: string[] = [];
  const watched = { ...w.ctx, publish: (m: StreamMessage) => { topics.push(m.topic); w.ctx.publish(m); } };
  const job = await w.taken();
  finishWork(watched, w.machineId, job.id, { result: GOOD });
  assert.ok(topics.includes('loops'));
  await w.taken();
  topics.length = 0;
  expireLeases(watched, w.ctx.now() + w.ctx.leaseMs + 1);
  assert.ok(topics.includes('loops'));
});

test('Undo of the draft takes the mock with it and keeps what it cost, and is refused while one is being made', async (t) => {
  const busy = await world(t);
  await busy.taken();
  assertRefused(await busy.undo(busy.addChange), 409, 'project_has_work', { kept: 'setup' });
  assert.equal(busy.jobs().length, 1);

  const w = await world(t);
  const job = await w.taken();
  w.spend(job, 0.02);
  w.finish(job, GOOD);
  const choice = (await w.keep('timer', false)).headers.get('x-change-id')!;
  const undone = await w.undo(w.addChange);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(all(w.s.db, 'SELECT 1 FROM jobs').length, 0);
  assert.deepEqual(all(w.s.db, 'SELECT job_id, project_id, cost_usd FROM model_runs').map((r) => ({ ...r })), [{ job_id: null, project_id: null, cost_usd: 0.02 }]);
  assertRefused(await w.undo(choice), 409, 'undo_changed_since', { table: 'start_mock' });
});
