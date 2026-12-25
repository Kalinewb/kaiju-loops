// Checking the promises through the app (server/routes/project-promises.ts): once the mock is tried and everything it added
// is kept or removed, the owner asks, one computer writes the sentences the app must keep, and the owner adds, changes and
// removes them with one undo line each. Nothing is built: no loop runs, and no attempt, goal or repository job is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { expireLeases } from '../server/engine/leases.ts';
import { PROMISES_MAX_SECONDS, PROMISES_MAX_USD } from '../server/engine/promises-job.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { PROMISES_SCHEMA, promisesPrompt } from '../server/engine/roles/promises.ts';
import { PROJECT_PROMISES_REFUSAL_CODES } from '../server/routes/project-promises.ts';
import type { StreamMessage } from '../shared/api.ts';
import type { PromiseLine } from '../shared/promise-list.ts';
import type { ClaimedJob, JobResult, PromisesPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const IDEA = 'A place for my recipes';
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
const PROMISES = ['You can add a recipe.', 'You can see your recipes.', 'You can use a cooking timer.'];
const LEFT_OUT = ['You cannot pay for anything in the app.'];
const answer = (promises = PROMISES, not_included = LEFT_OUT): JobResult => ({ outcome: 'ok', answer: { promises: { promises, not_included } } });
/** Something a model or a machine wrote: it may show in a technical text, never in a plain one. */
const THEIRS = 'zebra-text /srv/secret';
const sentence = (n: number) => `You can see thing number ${n} in the list.`;

/** A logged-in owner, a ready machine with a working AI provider, and a draft project with nothing asked yet. */
async function world(t: test.TestContext) {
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
  const path = `/api/projects/${id}/promises`;
  const ask = (body: unknown = {}) => s.call('POST', path, body);
  const add = (kind: unknown, text: unknown) => s.call('POST', `${path}/lines`, { kind, text });
  const edit = (line: string, text: unknown) => s.call('PATCH', `${path}/lines/${line}`, { text });
  const remove = (line: string) => s.call('DELETE', `${path}/lines/${line}`);
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const view = async () => (await s.call('GET', path)).json;
  const lines = async () => (await view()).lines as PromiseLine[];
  const jobs = () => all<{ id: string; state: string; machine_id: string }>(s.db,
    "SELECT id, state, machine_id FROM jobs WHERE json_extract(payload,'$.role_name')='promises' ORDER BY rowid");
  const claim = (machine = machineId) => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  const post = async (url: string, body: unknown) => {
    const r = await s.call('POST', `/api/projects/${id}/${url}`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  /** An ask that is taken, then its job claimed. */
  const taken = async () => {
    const r = await ask();
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.state, 'waiting');
    return claim()!;
  };
  /** A list written and answered. */
  const write = async (result: JobResult = answer()) => {
    const job = await taken();
    finish(job, result);
    return job.payload as unknown as PromisesPayload;
  };
  const choose = (part: string, kept: boolean | null) => post('mock/parts', { part, kept });
  const spend = (job: ClaimedJob, cost: number) => storeEvents(ctx, machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: cost, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  const changes = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  /** The talk, the drawing, the choice of a look and the mock; 'asked' leaves the mock unanswered. */
  const toMock = async (upTo: 'asked' | 'done' = 'done') => {
    await post('start-talk', { idea: IDEA });
    finish(claim()!, { outcome: 'ok', answer: { questions: [], summary: SUMMARY } });
    await post('looks', {});
    finish(claim()!, { outcome: 'ok', answer: { looks: [look('Calm list'), look('Big cards'), look('Dense table')] } });
    await post('looks/choose', { look: 0 });
    await post('mock', {});
    if (upTo === 'done') finish(claim()!, { outcome: 'ok', answer: { mock: MOCK } });
  };
  return { s, ctx, machineId, id, addChange, path, ask, add, edit, remove, undo, view, lines, jobs, claim, finish, post, taken, write, choose, spend, changes, toMock };
}
type World = Awaited<ReturnType<typeof world>>;

/** As `world`, with the mock done and, unless `decided` is false, the timer kept and the share button removed. */
async function tried(t: test.TestContext, { decided = true } = {}) {
  const w = await world(t);
  await w.toMock();
  if (decided) { await w.choose('timer', true); await w.choose('share', false); }
  return w;
}

/** The answer refuses with this code and its two wordings. */
function assertRefused(r: Reply, status: number, code: string, params: WordParams = {}) {
  const w = words(code, params);
  assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech, code);
  assert.equal(r.json.error, w.plain, code);
  assert.notEqual(r.json.tech, r.json.error, code);
}

/** What a refusal must leave as it was. */
const state = (w: World) => JSON.stringify([all(w.s.db, 'SELECT id, state, payload FROM jobs ORDER BY rowid'), w.changes()]);

async function refusedAndUnchanged(w: World, send: () => Promise<Reply>, status: number, code: string, params: WordParams = {}) {
  const before = state(w);
  assertRefused(await send(), status, code, params);
  assert.equal(state(w), before, code);
}

/** Everything building would make, which writing the list must not touch. */
const untouched = (w: World) => JSON.stringify([
  ...['projects', 'loops', 'goals', 'tasks', 'attempts', 'people', 'sensitive_areas', 'assign_rules']
    .map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`)),
  all(w.s.db, "SELECT id FROM jobs WHERE kind <> 'role' ORDER BY rowid"),
]);

const shown = (lines: PromiseLine[]) => lines.map((l) => [l.kind, l.text, l.by]);
const AI = [...PROMISES.map((t) => ['promise', t, 'ai']), ...LEFT_OUT.map((t) => ['not_included', t, 'ai'])];

test('nothing can be written before the mock is done, nor while a part is undecided', async (t) => {
  const w = await world(t);
  const none = { can_make: false, undecided: 0, state: 'none', lines: [], outdated: false, failure: null, cost_usd: 0 };
  assert.deepEqual(await w.view(), none);
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_no_mock');

  await w.toMock('asked');
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_no_mock');
  const mock = w.claim()!;
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_no_mock');
  w.finish(mock, { outcome: 'ok', answer: { mock: MOCK } });

  assert.deepEqual(await w.view(), { ...none, undecided: 2 });
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_undecided');
  assert.match(words('promises_undecided').plain, /Keep or Remove/);
  await w.choose('timer', true);
  assert.deepEqual(await w.view(), { ...none, undecided: 1 });
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_undecided');
  await w.choose('share', false);
  assert.deepEqual(await w.view(), { ...none, can_make: true });
  assert.equal(w.jobs().length, 0);
});

test('the job goes only to a real machine with a working provider, with the kept parts in its prompt and not the removed ones', async (t) => {
  const w = await tried(t);
  w.s.db.prepare("INSERT INTO machines (id, name, state, engineer_slots) VALUES ('sample-laptop','Sample laptop','ready',3)").run();
  w.s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES ('sample-laptop','cli1',1)").run();
  w.s.db.prepare("UPDATE projects SET machine_id='sample-laptop' WHERE id=?").run(w.id);
  w.s.db.prepare('UPDATE machine_providers SET ok=0 WHERE machine_id=?').run(w.machineId);
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline' WHERE id=?").run(w.machineId);
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_no_machine');
  w.s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(w.machineId);
  w.s.db.prepare('UPDATE machine_providers SET ok=1 WHERE machine_id=?').run(w.machineId);

  const asked = await w.ask();
  assert.equal(asked.status, 200, JSON.stringify(asked.json));
  assert.deepEqual(asked.json.wait, words('promises_wait_pickup'));
  assert.equal(asked.json.state, 'waiting');
  assert.deepEqual(w.jobs().map((j) => j.machine_id), [w.machineId]);
  assert.equal(w.claim('sample-laptop'), null);
  const job = w.claim()!;
  const payload = job.payload as unknown as PromisesPayload & { mock_job: string; choices: object };
  assert.equal(payload.role_name, 'promises');
  assert.equal(payload.provider_id, 'cli1');
  assert.deepEqual(payload.schema, PROMISES_SCHEMA);
  assert.deepEqual(payload.role, { provider_kind: 'claude-code', model: null, tier: 'small', effort: 'low' });
  assert.deepEqual([payload.max_seconds, payload.max_usd, PROMISES_MAX_SECONDS, PROMISES_MAX_USD], [300, 1, 300, 1]);
  assert.equal(payload.prompt, promisesPrompt({ idea: IDEA, answered: [], summary: SUMMARY, kept: ['Recipes', 'Add a recipe', 'A cooking timer.'] }));
  assert.ok(!payload.prompt.includes('share button'));
  assert.equal(payload.mock_job, one<{ id: string }>(w.s.db, "SELECT id FROM jobs WHERE json_extract(payload,'$.role_name')='mock'").id);
  assert.deepEqual(payload.choices, { timer: true, share: false });
  assert.equal((await w.view()).state, 'writing');
  await refusedAndUnchanged(w, () => w.ask(), 409, 'promises_running');

  w.spend(job, 0.04);
  w.finish(job, answer());
  const done = await w.view();
  assert.deepEqual({ ...done, lines: shown(done.lines) }, { can_make: true, undecided: 0, state: 'done', lines: AI, outdated: false, failure: null, cost_usd: 0.04 });
  const ids = done.lines.map((l: PromiseLine) => l.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual((await w.lines()).map((l) => l.id), ids, 'an id stays the same');
  assert.equal(w.claim(), null);
});

test('a queued job is replaced when asked for again, says why it waits, and is not handed out after a change', async (t) => {
  const w = await tried(t);
  await w.ask();
  const [first] = w.jobs();
  w.s.db.prepare('UPDATE machines SET engineer_slots=0').run();
  assert.equal((await w.view()).wait.code, 'promises_wait_slots');
  w.s.db.prepare("UPDATE machines SET engineer_slots=3, state='asleep'").run();
  assert.equal((await w.view()).wait.code, 'promises_wait_machine');
  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  assert.equal((await w.ask()).status, 200);
  assert.deepEqual(w.jobs().map((j) => j.state), ['queued']);
  assert.notEqual(w.jobs()[0]!.id, first!.id);

  await w.choose('share', true);
  assert.equal(w.claim(), null);
  const view = await w.view();
  assert.deepEqual([view.state, view.outdated, view.wait], ['waiting', true, words('promises_wait_changed')]);
  await w.choose('share', false);
  assert.equal(w.claim()!.id, w.jobs()[0]!.id);
});

test('an answer that fails the check, or none at all, gives "failed" with both wordings and no lines', async (t) => {
  const report = (result: JobResult) => async (w: World) => { w.finish(await w.taken(), result); };
  const cases: [string, (w: World) => Promise<unknown>][] = [
    ['promises_unreadable', report(answer(['You can add a recipe.']))],
    ['promises_unreadable', report(answer([...PROMISES.slice(1), `Open ${THEIRS} to see it.`]))],
    ['promises_failed', async (w) => finishWork(w.ctx, w.machineId, (await w.taken()).id, { error: THEIRS })],
    ['promises_failed', report({ outcome: 'error', detail: THEIRS })],
    ['promises_machine', report({ outcome: 'env_failed', detail: THEIRS })],
    ['promises_limit', report({ outcome: 'limit', limit: { window: 'five_hour', resets_at: Date.now() + 3_600_000, tech: THEIRS } })],
    ['promises_lost', async (w) => { await w.taken(); expireLeases(w.ctx, w.ctx.now() + w.ctx.leaseMs + 1); }],
  ];
  for (const [code, fail] of cases) {
    const w = await tried(t);
    await fail(w);
    const seen = await w.view();
    assert.equal(seen.state, 'failed', code);
    assert.deepEqual(seen.lines, [], code);
    assert.equal(seen.failure.code, code);
    assert.ok(seen.failure.tech && seen.failure.plain && seen.failure.tech !== seen.failure.plain, code);
    assert.ok(!/zebra|secret|five_hour/.test(seen.failure.plain), `${code}: ${seen.failure.plain}`);
    await refusedAndUnchanged(w, () => w.add('promise', 'You can print a recipe.'), 409, 'promises_not_done');
    // A lost lease left the machine asleep: it wakes, and asking again works.
    w.s.db.prepare("UPDATE machines SET state='ready' WHERE id=?").run(w.machineId);
    assert.equal((await w.ask()).json.state, 'waiting', code);
  }
});

test('adding, changing and removing a line each change the list, with one undo line each that Undo takes back and brings back', async (t) => {
  const w = await tried(t);
  await w.write();
  const before = w.changes();
  const [one1, two, three, left] = (await w.lines()) as [PromiseLine, PromiseLine, PromiseLine, PromiseLine];
  const topics: string[] = [];
  const publish = w.s.hub.publish.bind(w.s.hub);
  w.s.hub.publish = (m: StreamMessage) => { topics.push(m.topic); return publish(m); };

  const added = await w.add('promise', '  You can print a recipe.  ');
  assert.equal(added.status, 200, JSON.stringify(added.json));
  const addId = added.headers.get('x-change-id')!;
  assert.deepEqual(added.json, { changeId: addId, note: words('promises_line_added') });
  assert.deepEqual(topics, ['loops']);
  const afterAdd = await w.lines();
  assert.deepEqual(shown(afterAdd), [...AI, ['promise', 'You can print a recipe.', 'owner']]);

  const changed = await w.edit(two.id, 'You can see every recipe.');
  assert.deepEqual(changed.json.note, words('promises_line_changed'));
  const changeId = changed.headers.get('x-change-id')!;
  const removed = await w.remove(three.id);
  assert.deepEqual(removed.json.note, words('promises_line_removed'));
  const removeId = removed.headers.get('x-change-id')!;
  const now = await w.lines();
  assert.deepEqual(now.map((l) => [l.id, l.text, l.by]), [
    [one1.id, PROMISES[0], 'ai'], [two.id, 'You can see every recipe.', 'owner'], [left.id, LEFT_OUT[0], 'ai'], [afterAdd[4]!.id, 'You can print a recipe.', 'owner'],
  ]);
  assert.equal(w.changes(), before + 3);

  const told = topics.length;
  const same = await w.edit(two.id, ' You can see every recipe. ');
  assert.deepEqual(same.json, { changeId: null, note: words('promises_line_same') });
  assert.equal(same.headers.get('x-change-id'), null);
  assert.equal(w.changes(), before + 3);
  assert.equal(topics.length, told);

  // Undo of an older change of one line leaves the newer changes of the others.
  const unadded = await w.undo(addId);
  assert.equal(unadded.status, 200, JSON.stringify(unadded.json));
  assert.deepEqual((await w.lines()).map((l) => l.text), [PROMISES[0], 'You can see every recipe.', LEFT_OUT[0]]);
  const unchanged = await w.undo(changeId);
  assert.equal(unchanged.status, 200, JSON.stringify(unchanged.json));
  assert.deepEqual((await w.lines()).map((l) => [l.text, l.by]), [[PROMISES[0], 'ai'], [PROMISES[1], 'ai'], [LEFT_OUT[0], 'ai']]);
  const unremoved = await w.undo(removeId);
  assert.equal(unremoved.status, 200, JSON.stringify(unremoved.json));
  assert.deepEqual(shown(await w.lines()), AI, 'each line is back in its place');
  assert.equal(topics.at(-1), 'loops');

  // Undo of the Undo.
  assert.equal((await w.undo(unadded.json.changeId)).status, 200);
  assert.equal((await w.undo(unchanged.json.changeId)).status, 200);
  assert.equal((await w.undo(unremoved.json.changeId)).status, 200);
  assert.deepEqual(await w.lines(), now);

  // A newer change of the same line is not lost.
  const again = await w.edit(two.id, 'You can see all your recipes.');
  const later = await w.edit(two.id, 'You can see your recipes in a list.');
  assertRefused(await w.undo(again.headers.get('x-change-id')!), 409, 'undo_changed_since', { table: 'start_promise' });
  assert.equal((await w.undo(later.headers.get('x-change-id')!)).status, 200);
  assert.equal((await w.lines())[1]!.text, 'You can see all your recipes.');

  // Once a newer list is asked for, the old one is not changed by Undo.
  const last = (await w.remove(two.id)).headers.get('x-change-id')!;
  await w.ask();
  assertRefused(await w.undo(last), 409, 'undo_changed_since', { table: 'start_promise' });
});

test('every refusal of a line has both wordings and changes nothing: the limits, a repeated text and bad input', async (t) => {
  const seen = new Set<string>();
  const w = await tried(t);
  const check = async (send: () => Promise<Reply>, status: number, code: string, params: WordParams = {}) => {
    await refusedAndUnchanged(w, send, status, code, params);
    seen.add(code);
  };
  await check(() => w.add('promise', 'A line.'), 409, 'promises_not_done');
  await w.write();
  const [first, second] = (await w.lines()) as [PromiseLine, PromiseLine];

  for (const text of ['', '   ', '\n']) {
    await check(() => w.add('promise', text), 400, 'promises_text_empty');
    await check(() => w.edit(first.id, text), 400, 'promises_text_empty');
  }
  for (const text of ['Two\nlines', 'Two\u2028lines', 'A\ttab']) {
    await check(() => w.add('promise', text), 400, 'promises_text_lines');
    await check(() => w.edit(first.id, text), 400, 'promises_text_lines');
  }
  await check(() => w.add('promise', 'x'.repeat(161)), 400, 'promises_text_long', { max: 160 });
  await check(() => w.edit(first.id, 'x'.repeat(161)), 400, 'promises_text_long', { max: 160 });
  await check(() => w.add('not_included', `  ${PROMISES[0]!.toUpperCase()} `), 409, 'promises_text_repeated');
  await check(() => w.edit(second.id, PROMISES[0]), 409, 'promises_text_repeated');
  for (const [kind, text] of [['other', 'A line.'], ['promise', 1], [undefined, 'A line.']]) await check(() => w.add(kind, text), 400, 'promises_bad_request');
  await check(() => w.s.call('PATCH', `${w.path}/lines/${first.id}`, { text: 'A line.', kind: 'promise' }), 400, 'promises_bad_request');
  await check(() => w.ask({ other: 1 }), 400, 'promises_bad_request');
  await check(() => w.edit('nothing', 'A line.'), 404, 'promises_no_line');
  await check(() => w.remove('nothing'), 404, 'promises_no_line');

  // One character and 160 characters are both lines; what looks like markup is kept as it was typed.
  assert.equal((await w.edit(first.id, 'x')).status, 200);
  assert.equal((await w.edit(first.id, '<b>'.padEnd(160, 'y'))).status, 200);
  assert.equal((await w.lines())[0]!.text, '<b>'.padEnd(160, 'y'));
  // A change of capitals alone is the same line changed, not a repeat of another.
  assert.equal((await w.edit(second.id, PROMISES[1]!.toUpperCase())).status, 200);

  // 20 promises and 12 "not included" lines.
  let n = 0;
  const count = async (kind: PromiseLine['kind']) => (await w.lines()).filter((l) => l.kind === kind).length;
  while (await count('promise') < 20) assert.equal((await w.add('promise', sentence(++n))).status, 200);
  await check(() => w.add('promise', sentence(100)), 409, 'promises_many', { max: 20 });
  while (await count('not_included') < 12) assert.equal((await w.add('not_included', sentence(++n))).status, 200);
  await check(() => w.add('not_included', sentence(101)), 409, 'promises_many_left_out', { max: 12 });

  // Undo keeps the same rules.
  const removal = (await w.remove(second.id)).headers.get('x-change-id')!;
  const filler = (await w.add('promise', sentence(102))).headers.get('x-change-id')!;
  await check(() => w.undo(removal), 409, 'promises_undo_full');
  assert.equal((await w.undo(filler)).status, 200);
  await w.remove((await w.lines()).at(-1)!.id);
  const spare = (await w.add('not_included', PROMISES[1]!)).headers.get('x-change-id')!;
  await check(() => w.undo(removal), 409, 'promises_undo_repeated');
  assert.equal((await w.undo(spare)).status, 200);
  assert.equal((await w.undo(removal)).status, 200);

  w.s.db.prepare('UPDATE machine_providers SET ok=0').run();
  await check(() => w.ask(), 409, 'promises_no_provider');
  w.s.db.prepare("UPDATE machines SET state='offline'").run();
  await check(() => w.ask(), 409, 'promises_no_machine');
  w.s.db.prepare("UPDATE machines SET state='ready'").run();
  w.s.db.prepare('UPDATE machine_providers SET ok=1').run();
  await w.choose('share', null);
  await check(() => w.ask(), 409, 'promises_undecided');
  await w.choose('share', false);
  await w.taken();
  await check(() => w.ask(), 409, 'promises_running');
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  await check(() => w.ask(), 409, 'promises_project_ready');

  // 'promises_no_mock' is shown by the first test of this file.
  assert.deepEqual([...seen, 'promises_no_mock'].sort(), [...PROJECT_PROMISES_REFUSAL_CODES].sort());
});

test("after another choice the lines are still there and marked outdated, and writing again keeps the owner's own once", async (t) => {
  const w = await tried(t);
  await w.write();
  const [first] = (await w.lines()) as [PromiseLine];
  await w.edit(first.id, 'You can add a recipe with a photo.');
  await w.add('promise', 'You can print a recipe.');
  await w.add('not_included', 'You cannot order food in the app.');
  const before = await w.lines();

  await w.choose('share', true);
  const seen = await w.view();
  assert.deepEqual([seen.state, seen.outdated, seen.lines], ['done', true, before]);
  await w.choose('share', false);
  assert.equal((await w.view()).outdated, false);
  await w.choose('timer', false);
  assert.equal((await w.view()).outdated, true);
  // Another mock.
  await w.post('mock', {});
  assert.deepEqual([(await w.view()).outdated, await w.lines()], [true, before]);
  w.finish(w.claim()!, { outcome: 'ok', answer: { mock: MOCK } });
  await w.choose('timer', true);
  await w.choose('share', false);
  assert.equal((await w.view()).outdated, true, 'the same choices on another mock');

  // The model writes one of the owner's sentences too: it is there once, and stays the owner's.
  await w.write(answer([...PROMISES, 'You can print a recipe.']));
  const again = await w.view();
  assert.equal(again.outdated, false);
  assert.deepEqual(shown(again.lines), [
    ['promise', PROMISES[0], 'ai'], ['promise', PROMISES[1], 'ai'], ['promise', PROMISES[2], 'ai'],
    ['promise', 'You can print a recipe.', 'owner'], ['not_included', LEFT_OUT[0], 'ai'],
    ['promise', 'You can add a recipe with a photo.', 'owner'], ['not_included', 'You cannot order food in the app.', 'owner'],
  ]);
  for (const { id } of before.filter((l) => l.by === 'owner')) assert.ok(again.lines.some((l: PromiseLine) => l.id === id), 'an owner line keeps its id');
  assert.equal(new Set(again.lines.map((l: PromiseLine) => l.id)).size, again.lines.length);

  // A writing that fails, and one that is replaced while it waits, lose none of them.
  await w.write({ outcome: 'error' });
  await w.ask();
  await w.write();
  const owned = (await w.lines()).filter((l) => l.by === 'owner').map((l) => l.text).sort();
  assert.deepEqual(owned, ['You can add a recipe with a photo.', 'You can print a recipe.', 'You cannot order food in the app.']);
});

test("the owner's lines are never dropped: the model's give way at the limit", async (t) => {
  const w = await tried(t);
  await w.write();
  for (let n = 1; n <= 17; n++) await w.add('promise', sentence(n));
  await w.write(answer(Array.from({ length: 12 }, (_, i) => sentence(200 + i))));
  const lines = (await w.lines()).filter((l) => l.kind === 'promise');
  assert.equal(lines.length, 20);
  assert.equal(lines.filter((l) => l.by === 'owner').length, 17);
});

test('a project that is no longer being set up is refused', async (t) => {
  const w = await tried(t);
  await w.write();
  const [first] = (await w.lines()) as [PromiseLine];
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  for (const send of [() => w.ask(), () => w.add('promise', 'A line.'), () => w.edit(first.id, 'A line.'), () => w.remove(first.id)]) {
    await refusedAndUnchanged(w, send, 409, 'promises_project_ready');
  }
  assert.equal((await w.view()).can_make, false);
  w.s.db.prepare("UPDATE projects SET setup_state='setting_up' WHERE id=?").run(w.id);
  await w.ask();
  w.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(w.id);
  assert.equal(w.claim(), null, 'a job that waits is not handed out');
  for (const [method, url] of [['GET', ''], ['POST', ''], ['POST', '/lines'], ['PATCH', '/lines/x'], ['DELETE', '/lines/x']] as const) {
    assertRefused(await w.s.call(method, `/api/projects/no-such/promises${url}`, method === 'GET' || method === 'DELETE' ? undefined : {}), 404, 'refusal_project_gone');
  }
});

test('the end and the loss of a job each tell the screens', async (t) => {
  const w = await tried(t);
  const topics: string[] = [];
  const watched = { ...w.ctx, publish: (m: StreamMessage) => { topics.push(m.topic); w.ctx.publish(m); } };
  const job = await w.taken();
  finishWork(watched, w.machineId, job.id, { result: answer() });
  assert.ok(topics.includes('loops'));
  await w.taken();
  topics.length = 0;
  expireLeases(watched, w.ctx.now() + w.ctx.leaseMs + 1);
  assert.ok(topics.includes('loops'));
});

test('Undo of the draft removes the jobs and keeps the money spent, and is refused while one is being written', async (t) => {
  const busy = await tried(t);
  await busy.taken();
  assertRefused(await busy.undo(busy.addChange), 409, 'project_has_work', { kept: 'setup' });
  assert.equal(busy.jobs().length, 1);

  const w = await tried(t);
  for (const cost of [0.02, 0.03]) {
    const job = await w.taken();
    w.spend(job, cost);
    w.finish(job, answer());
  }
  assert.equal((await w.view()).cost_usd, 0.05);
  const change = (await w.add('promise', 'You can print a recipe.')).headers.get('x-change-id')!;
  const undone = await w.undo(w.addChange);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.equal(all(w.s.db, 'SELECT 1 FROM jobs').length, 0);
  assert.deepEqual(all(w.s.db, "SELECT job_id, project_id, cost_usd FROM model_runs ORDER BY cost_usd").map((r) => ({ ...r })),
    [{ job_id: null, project_id: null, cost_usd: 0.02 }, { job_id: null, project_id: null, cost_usd: 0.03 }]);
  assertRefused(await w.undo(change), 409, 'undo_changed_since', { table: 'start_promise' });
});

test('writing and changing the list makes no loop, attempt, goal or repository job', async (t) => {
  const w = await tried(t);
  const before = untouched(w);
  await w.write();
  const [first] = (await w.lines()) as [PromiseLine];
  await w.add('promise', 'You can print a recipe.');
  await w.edit(first.id, 'You can write a recipe down.');
  await w.remove(first.id);
  await w.write();
  assert.equal(w.claim(), null, 'nothing else was started');
  assert.equal(untouched(w), before);
  assert.equal(one<{ state: string }>(w.s.db, 'SELECT state FROM loops WHERE project_id=?', w.id).state, 'setting_up');
});
