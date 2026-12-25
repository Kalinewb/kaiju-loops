// Choosing a look through the app (server/routes/project-looks.ts): after the start talk's summary the owner asks, one
// computer draws three example screens, and the owner's choice is kept with one undo line. Nothing is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { saveProviderKey } from '../server/engine/keys.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { LOOKS_MAX_SECONDS, LOOKS_MAX_USD } from '../server/engine/looks-job.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { LOOKS_SCHEMA, looksPrompt } from '../server/engine/roles/looks.ts';
import { PROJECT_LOOKS_REFUSAL_CODES } from '../server/routes/project-looks.ts';
import type { StreamMessage } from '../shared/api.ts';
import { MAX_LOOK_NOTE } from '../shared/looks.ts';
import type { ClaimedJob, JobResult, LooksPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const screen = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const LOOKS = [screen('Calm list'), screen('Big cards'), screen('Dense table')];
const GOOD: JobResult = { outcome: 'ok', answer: { looks: LOOKS } };
/** Something a model or a machine wrote: it may show in a technical text, never in a plain one. */
const THEIRS = 'zebra-text /srv/secret';

/** A logged-in owner, a ready machine with a working AI provider, and a draft project, made through the app. */
async function world(t: test.TestContext, { talked = true } = {}) {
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
  const path = `/api/projects/${id}/looks`;
  const ask = (body: unknown = {}) => s.call('POST', path, body);
  const choose = (look: unknown) => s.call('POST', `${path}/choose`, { look });
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const view = async () => (await s.call('GET', path)).json;
  const jobs = () => all<{ id: string; state: string; machine_id: string }>(s.db,
    "SELECT id, state, machine_id FROM jobs WHERE json_extract(payload,'$.role_name')='looks' ORDER BY rowid");
  const claim = (machine = machineId) => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  /** An ask that is taken, then its job claimed. */
  const taken = async (body: unknown = {}) => {
    const r = await ask(body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.state, 'waiting');
    return claim()!;
  };
  /** Three screens drawn from the current summary. */
  const draw = async (body: unknown = {}) => {
    const job = await taken(body);
    finish(job, GOOD);
    return job.payload as unknown as LooksPayload;
  };
  /** One round of the start talk, asked, claimed and answered. */
  const talk = async (idea = IDEA, answer: unknown = { questions: [], summary: SUMMARY }) => {
    const r = await s.call('POST', `/api/projects/${id}/start-talk`, { idea });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    finish(claim()!, { outcome: 'ok', answer });
  };
  /** The machine reports what a run cost. */
  const spend = (job: ClaimedJob, cost: number, kind = 'claude-code') => storeEvents(ctx, machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: kind, model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  const changes = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  if (talked) await talk();
  return { s, ctx, machineId, id, addChange, path, ask, choose, undo, view, jobs, claim, finish, taken, draw, talk, spend, changes };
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

/** Everything the owner set up, which drawing must not touch. */
const settings = (w: World) => JSON.stringify(['projects', 'loops', 'goals', 'tasks', 'people', 'sensitive_areas', 'assign_rules', 'changes']
  .map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`)));

/** The data the model is given: the last line of its prompt. */
const promptData = (p: LooksPayload) => JSON.parse(p.prompt.split('\n').at(-1)!);

test('after a summary an ask queues one job, a machine claims it with no loop running, and three looks are shown with their cost', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.view(), { can_draw: true, state: 'none', looks: [], chosen: null, failure: null, cost_usd: 0 });
  const before = settings(w);

  const asked = await w.ask();
  assert.equal(asked.status, 200, JSON.stringify(asked.json));
  assert.deepEqual(asked.json, { can_draw: true, state: 'waiting', looks: [], chosen: null, failure: null, cost_usd: 0, wait: words('looks_wait_pickup') });
  assert.equal(w.jobs().length, 1);
  assert.equal(one<{ state: string }>(w.s.db, 'SELECT state FROM loops WHERE project_id=?', w.id).state, 'setting_up');

  const job = w.claim()!;
  const { key, name } = one<{ key: string; name: string }>(w.s.db, 'SELECT key, name FROM projects WHERE id=?', w.id);
  const { id: talkJob } = one<{ id: string }>(w.s.db, "SELECT id FROM jobs WHERE json_extract(payload,'$.role_name')='start'");
  assert.deepEqual(job.payload as unknown, {
    kind: 'role', role_name: 'looks', person_id: null, provider_id: 'cli1',
    project: { id: w.id, key, name, repo_url: null, main_branch: 'main' },
    prompt: looksPrompt({ idea: IDEA, answered: [], summary: SUMMARY, opinion: null }), schema: LOOKS_SCHEMA,
    role: { provider_kind: 'claude-code', model: null, tier: 'small', effort: 'low' },
    max_seconds: LOOKS_MAX_SECONDS, max_usd: LOOKS_MAX_USD, opinion: null, talk_job: talkJob,
  });
  assert.deepEqual([LOOKS_MAX_SECONDS, LOOKS_MAX_USD], [300, 1]);
  assert.equal((await w.view()).state, 'drawing');

  w.spend(job, 0.03);
  w.finish(job, GOOD);
  assert.deepEqual(await w.view(), { can_draw: true, state: 'done', looks: LOOKS, chosen: null, failure: null, cost_usd: 0.03 });
  assert.equal(w.claim(), null, 'nothing else was started');
  assert.equal(settings(w), before, 'nothing was filled in');

  const again = await w.taken();
  w.spend(again, 0.02);
  w.finish(again, GOOD);
  assert.equal((await w.view()).cost_usd, 0.05);
});

test('every refusal has its status, code and both wordings, and makes no job', async (t) => {
  const seen = new Set<string>();
  const check = async (w: World, send: () => Promise<Reply>, status: number, code: string, params: WordParams = {}) => {
    const state = () => JSON.stringify([w.jobs(), w.changes()]);
    const before = state();
    assertRefused(await send(), status, code, params);
    assert.equal(state(), before, code);
    seen.add(code);
  };
  const opinion = { liked: [0], disliked: [1], note: '' };

  const bare = await world(t, { talked: false });
  await check(bare, () => bare.ask(), 409, 'looks_no_summary');
  await check(bare, () => bare.choose(0), 409, 'looks_not_done');
  assertRefused(await bare.s.call('GET', '/api/projects/no-such/looks'), 404, 'refusal_project_gone');
  assertRefused(await bare.s.call('POST', '/api/projects/no-such/looks', {}), 404, 'refusal_project_gone');
  assertRefused(await bare.s.call('POST', '/api/projects/no-such/looks/choose', { look: 0 }), 404, 'refusal_project_gone');

  const w = await world(t);
  await check(w, () => w.ask({ opinion }), 409, 'looks_not_done');
  await check(w, () => w.choose(null), 409, 'looks_not_done');
  for (const body of [
    { other: 1 }, { opinion: null }, { opinion: {} }, { opinion, other: 1 }, { opinion: { ...opinion, liked: [3] } },
    { opinion: { ...opinion, liked: ['0'] } }, { opinion: { ...opinion, liked: [0, 0] } }, { opinion: { ...opinion, disliked: [0] } },
    { opinion: { ...opinion, note: 1 } }, { opinion: { liked: [], disliked: [] } },
  ]) await check(w, () => w.ask(body), 400, 'looks_bad_request');
  for (const body of [{}, { look: 3 }, { look: '1' }, { look: 1, other: 1 }]) {
    await check(w, () => w.s.call('POST', `${w.path}/choose`, body), 400, 'looks_bad_request');
  }
  await check(w, () => w.ask({ opinion: { ...opinion, note: 'x'.repeat(MAX_LOOK_NOTE + 1) } }), 400, 'looks_note_long', { max: MAX_LOOK_NOTE });

  w.s.db.prepare('UPDATE machine_providers SET ok=0').run();
  await check(w, () => w.ask(), 409, 'looks_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline'").run();
  await check(w, () => w.ask(), 409, 'looks_no_machine');
  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  w.s.db.prepare('UPDATE machine_providers SET ok=1').run();

  await w.taken();
  await check(w, () => w.ask(), 409, 'looks_running');
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  await check(w, () => w.ask(), 409, 'looks_project_ready');
  await check(w, () => w.choose(0), 409, 'looks_project_ready');
  assert.equal((await w.view()).can_draw, false);

  assert.deepEqual([...seen].sort(), [...PROJECT_LOOKS_REFUSAL_CODES].sort());
});

test('screens can be asked for only after a summary, and those of an older summary count as none', async (t) => {
  const w = await world(t, { talked: false });
  assert.equal((await w.view()).can_draw, false);
  await w.talk(IDEA, { questions: ['Who uses it?'], summary: null });
  assert.equal((await w.view()).can_draw, false);
  await w.talk();
  const job = await w.taken();
  w.spend(job, 0.02);
  w.finish(job, GOOD);
  assert.equal((await w.choose(1)).status, 200);

  await w.talk('A list of chores', { questions: [], summary: { ...SUMMARY, name: 'Chores' } });
  assert.deepEqual(await w.view(), { can_draw: true, state: 'none', looks: [], chosen: null, failure: null, cost_usd: 0.02 });
  assertRefused(await w.choose(0), 409, 'looks_not_done');

  // A drawing that still waits when the summary changes is not paid for.
  assert.equal((await w.ask()).status, 200);
  await w.talk('A garden diary');
  assert.equal(w.claim(), null);
  assert.equal((await w.view()).state, 'none');
  await w.draw();
  assert.equal(w.jobs().filter((j) => j.state === 'queued').length, 0, 'the old one was replaced');
});

test('each way of failing has its own code, and nothing a model or machine wrote is in the plain wording', async (t) => {
  const limitAt = Date.now() + 3_600_000;
  const report = (result: JobResult) => async (w: World) => { w.finish(await w.taken(), result); };
  const withScript = [{ ...LOOKS[0], html: `<main><script>${THEIRS}</script></main>` }, LOOKS[1], LOOKS[2]];
  const cases: [string, (w: World) => Promise<unknown>][] = [
    ['looks_failed', async (w) => finishWork(w.ctx, w.machineId, (await w.taken()).id, { error: THEIRS })],
    ['looks_failed', report({ outcome: 'error', detail: THEIRS })],
    ['looks_machine', report({ outcome: 'env_failed', detail: THEIRS })],
    ['looks_limit', report({ outcome: 'limit', limit: { window: 'five_hour', resets_at: limitAt, tech: THEIRS } })],
    ['looks_lost', async (w) => { await w.taken(); expireLeases(w.ctx, w.ctx.now() + w.ctx.leaseMs + 1); }],
    ['looks_unreadable', report({ outcome: 'ok', answer: { looks: LOOKS.slice(1), extra: THEIRS } })],
    ['looks_unreadable', report({ outcome: 'ok', answer: { looks: withScript } })],
  ];
  for (const [code, make] of cases) {
    const w = await world(t);
    await make(w);
    const seen = await w.view();
    assert.equal(seen.state, 'failed', code);
    assert.deepEqual(seen.looks, [], code);
    assert.equal(seen.failure.code, code);
    assert.ok(seen.failure.tech && seen.failure.plain && seen.failure.tech !== seen.failure.plain, code);
    assert.ok(!/zebra|secret|five_hour|script/.test(seen.failure.plain), `${code}: ${seen.failure.plain}`);
    if (['looks_failed', 'looks_machine'].includes(code)) assert.match(seen.failure.tech, /zebra-text/, code);
    if (code === 'looks_limit') {
      const at = new Date(limitAt);
      assert.ok(seen.failure.plain.includes(`${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`), seen.failure.plain);
    }
    // After a failure, asking again makes a new job. A lost lease left the machine asleep: it wakes.
    w.s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(w.machineId);
    const again = await w.ask();
    assert.equal(again.json.state, 'waiting', `${code}: ${JSON.stringify(again.json)}`);
    assert.equal(w.jobs().length, 2, code);
  }
});

test('a queued job says why it waits, and asking again leaves one job', async (t) => {
  const w = await world(t);
  const wait = async () => (await w.view()).wait.code;
  await w.ask();
  assert.equal(await wait(), 'looks_wait_pickup');
  w.s.db.prepare('UPDATE machines SET engineer_slots=0').run();
  assert.equal(await wait(), 'looks_wait_slots');
  w.s.db.prepare("UPDATE machines SET engineer_slots=3, state='asleep'").run();
  assert.equal(await wait(), 'looks_wait_machine');

  const other = joinMachine(w.s.db, 'Server').machine_id;
  w.s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3 WHERE id=?").run(other);
  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(other);
  const [first] = w.jobs();
  assert.equal((await w.ask()).status, 200);
  assert.deepEqual(w.jobs().map((j) => [j.state, j.machine_id]), [['queued', other]]);
  assert.notEqual(w.jobs()[0].id, first.id);
});

test('what the owner said about the looks is in the next prompt, with their names, and survives a failed drawing', async (t) => {
  const w = await world(t);
  await w.draw();
  const said = { liked: [2], disliked: [0, 1], note: '  Less grey.  ' };
  const named = (i: number) => ({ name: LOOKS[i].name, line: LOOKS[i].line });
  const opinion = { liked: [named(2)], disliked: [named(0), named(1)], note: 'Less grey.' };

  const job = await w.taken({ opinion: said });
  const payload = job.payload as unknown as LooksPayload;
  assert.deepEqual(payload.opinion, opinion);
  assert.deepEqual(promptData(payload).opinion, opinion);
  w.finish(job, { outcome: 'error' });

  assert.deepEqual(promptData(await w.draw()).opinion, opinion, 'asking again keeps the words');
  assert.equal(promptData(await w.draw()).opinion, undefined, 'new screens asked for without words');
});

test('a choice has one undo line, and newly drawn screens have no choice yet', async (t) => {
  const w = await world(t);
  await w.draw();
  const chosen = async () => (await w.view()).chosen;
  const lines = w.changes();
  const topics: string[] = [];
  const publish = w.s.hub.publish.bind(w.s.hub);
  w.s.hub.publish = (m: StreamMessage) => { topics.push(m.topic); return publish(m); };

  const first = await w.choose(1);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const changeId = first.headers.get('x-change-id')!;
  assert.deepEqual(first.json, { changeId, note: words('look_chosen', { name: 'Big cards' }) });
  assert.equal(first.json.note.plain, 'You chose the look "Big cards".');
  assert.deepEqual(topics, ['loops']);
  assert.equal(await chosen(), 1);

  assert.equal((await w.choose(2)).status, 200);
  assert.equal(await chosen(), 2);
  const cleared = await w.choose(null);
  assert.deepEqual(cleared.json.note, words('look_cleared'));
  assert.equal(await chosen(), null);
  assert.equal(w.changes(), lines + 3);

  const told = topics.length;
  const same = await w.choose(null);
  assert.deepEqual(same.json, { changeId: null, note: words('look_same') });
  assert.equal(same.headers.get('x-change-id'), null);
  assert.equal(w.changes(), lines + 3);
  assert.equal(topics.length, told);

  const undone = await w.undo(cleared.headers.get('x-change-id')!);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(await chosen(), 2);
  assert.equal(topics.at(-1), 'loops');
  assert.equal((await w.undo(undone.json.changeId)).status, 200);
  assert.equal(await chosen(), null);
  assertRefused(await w.undo(changeId), 409, 'undo_changed_since', { table: 'start_look' });

  assert.equal((await w.choose(0)).status, 200);
  await w.draw();
  assert.equal(await chosen(), null);
});

test('after the setup is finished a queued job is not handed out', async (t) => {
  const w = await world(t);
  await w.ask();
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  assert.equal(w.claim(), null);
  assert.deepEqual(w.jobs().map((j) => j.state), ['queued']);
  w.s.db.prepare("UPDATE projects SET setup_state='setting_up' WHERE id=?").run(w.id);
  assert.ok(w.claim());
});

test('Undo of the draft takes the screens with it and keeps what they cost', async (t) => {
  const w = await world(t);
  const job = await w.taken();
  w.spend(job, 0.02);
  w.finish(job, GOOD);
  const choice = (await w.choose(1)).headers.get('x-change-id')!;

  const undone = await w.undo(w.addChange);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(all(w.s.db, 'SELECT 1 FROM jobs').length, 0);
  assert.deepEqual(all(w.s.db, 'SELECT job_id, project_id, cost_usd FROM model_runs').map((r) => ({ ...r })), [{ job_id: null, project_id: null, cost_usd: 0.02 }]);
  assertRefused(await w.undo(choice), 409, 'undo_changed_since', { table: 'start_look' });
});

test('Undo of the draft is refused while screens are being drawn', async (t) => {
  const w = await world(t);
  await w.taken();
  const state = () => JSON.stringify([w.jobs(), w.changes()]);
  const before = state();
  assertRefused(await w.undo(w.addChange), 409, 'project_has_work', { kept: 'setup' });
  assert.equal(state(), before);
});

test('a sample machine never gets a drawing', async (t) => {
  const w = await world(t);
  w.s.db.prepare("INSERT INTO machines (id, name, state, engineer_slots) VALUES ('sample-laptop','Sample laptop','ready',3)").run();
  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES ('sample-laptop','cli1',1)").run();
  w.s.db.prepare("UPDATE projects SET machine_id='sample-laptop' WHERE id=?").run(w.id);
  w.s.db.prepare("UPDATE machines SET state='offline' WHERE id=?").run(w.machineId);
  assertRefused(await w.ask(), 409, 'looks_no_machine');
  assert.equal(w.jobs().length, 0);
});

test('the end and the loss of a drawing each tell the screens', async (t) => {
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

test('the run is kept under the provider the payload names, and an address provider is handed its key', async (t) => {
  const w = await world(t);
  const job = await w.taken();
  w.s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('other','openai-compat','Other',1)").run();
  w.spend(job, 0.01, 'openai-compat');
  assert.deepEqual(all<{ provider_id: string }>(w.s.db, 'SELECT provider_id FROM model_runs').map((r) => r.provider_id), ['cli1']);

  const api = await world(t);
  api.s.db.prepare('DELETE FROM machine_providers').run();
  api.s.db.prepare("INSERT INTO providers (id, kind, name, base_url, models, created_at) VALUES ('api','openai-compat','api','http://127.0.0.1:1111/api',?,1)")
    .run(JSON.stringify([{ id: 'm-small', tier: 'small' }]));
  saveProviderKey(api.s.dir, 'api', 'not-a-real-key');
  const handed = await api.taken();
  assert.equal((handed.payload as unknown as LooksPayload).provider_id, 'api');
  assert.deepEqual(handed.connection, { base_url: 'http://127.0.0.1:1111/api', api_key: 'not-a-real-key' });
});
