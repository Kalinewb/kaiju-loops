// What the owner kept or removed in earlier mocks of the same round (GET and POST /api/projects/:id/mock): it is listed on the
// newest mock, can still be changed with one undo line each, and reaches the next mock, the promises and the plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ClaimedJob, JobResult, MockPayload, PromisesPayload } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const look = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const TIMER = 'A cooking timer.';
const SHARE = 'A share button.';
const MOCK = {
  css: 'body{padding:8px}',
  screens: [
    { id: 'list', title: 'Recipes', html: '<main><h1>Recipes</h1><label for="vm-go-add">Add one</label></main>' },
    { id: 'add', title: 'Add a recipe', html: '<main><div id="timer">Timer</div><div id="share">Share</div></main>' },
  ],
  added: [{ screen: 'add', part: 'timer', text: TIMER }, { screen: 'add', part: 'share', text: SHARE }],
};
const NOTHING_ADDED = { ...MOCK, added: [] };
const TIMER_AGAIN = { ...MOCK, added: [MOCK.added[0]!] };
const PROMISES = { promises: ['You can add a recipe.', 'You can see your recipes.', 'You can remove a recipe.'], not_included: ['You cannot pay for anything in the app.'] };

const entry = (n: number, text: string, kept: boolean | null) => ({ n, text, kept });
/** Timer kept and share removed, as every test starts after its first mock. */
const BOTH = [entry(0, TIMER, true), entry(1, SHARE, false)];

/** The data the model is given: the last line of its prompt. */
const promptData = (p: MockPayload | PromisesPayload) => JSON.parse(p.prompt.split('\n').at(-1)!);
const told = (p: MockPayload) => [promptData(p).kept, promptData(p).removed];

/** A logged-in owner, a ready machine with a working AI provider, and a draft project with a chosen look. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  const path = `/api/projects/${id}/mock`;
  const post = async (url: string, body: unknown) => {
    const r = await s.call('POST', `/api/projects/${id}/${url}`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  const view = async () => (await s.call('GET', path)).json;
  const send = (body: unknown) => s.call('POST', `${path}/parts`, body);
  const choose = (part: string, kept: boolean | null) => post('mock/parts', { part, kept });
  /** A choice on an entry of earlier mocks. */
  const change = (earlier: number, kept: boolean | null) => post('mock/parts', { earlier, kept });
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  /** A mock asked for, made and answered; returns what its job was told. */
  const make = async (mock: unknown = MOCK) => {
    await post('mock', {});
    const job = claim();
    finish(job, { outcome: 'ok', answer: { mock } });
    return job.payload as unknown as MockPayload;
  };
  /** The talk, the drawing and the choice of a look. */
  const toLook = async (idea = 'A place for my recipes') => {
    await post('start-talk', { idea });
    finish(claim(), { outcome: 'ok', answer: { questions: [], summary: SUMMARY } });
    await post('looks', {});
    finish(claim(), { outcome: 'ok', answer: { looks: [look('Calm list'), look('Big cards'), look('Dense table')] } });
    await post('looks/choose', { look: 0 });
  };
  /** The promises written; returns what their job was told the app holds. */
  const write = async () => {
    await post('promises', {});
    const job = claim();
    finish(job, { outcome: 'ok', answer: { promises: PROMISES } });
    return promptData(job.payload as unknown as PromisesPayload).kept as string[];
  };
  /** The parts the AI added among the things to confirm. */
  const aiParts = async () => {
    const r = await s.call('GET', `/api/projects/${id}/confirm`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.state, 'ready');
    return (r.json.items as { kind: string; text: string; asked_by: string }[]).filter((i) => i.kind === 'part' && i.asked_by === 'ai').map((i) => i.text);
  };
  const changes = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  await toLook();
  return { s, id, path, post, claim, finish, view, send, choose, change, undo, make, toLook, write, aiParts, changes };
}
type World = Awaited<ReturnType<typeof world>>;

/** A first mock with the timer kept and the share button removed, then made again with nothing added. */
async function remade(t: test.TestContext) {
  const w = await world(t);
  await w.make();
  await w.choose('timer', true);
  await w.choose('share', false);
  await w.make(NOTHING_ADDED);
  return w;
}

/** The answer refuses with this code and its two wordings. */
function assertRefused(r: Reply, status: number, code: string, params: WordParams = {}) {
  const w = words(code as Parameters<typeof words>[0], params);
  assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech, code);
  assert.equal(r.json.error, w.plain, code);
  assert.notEqual(r.json.tech, r.json.error, code);
}

const earlier = async (w: World) => (await w.view()).earlier;

test('what was kept and removed is listed on the mock made again, and a first mock has no such list', async (t) => {
  const w = await world(t);
  await w.make();
  assert.ok(!('earlier' in await w.view()));
  await w.choose('timer', true);
  await w.choose('share', false);
  assert.ok(!('earlier' in await w.view()), 'the choices of this mock are on their rows');

  await w.make(NOTHING_ADDED);
  const view = await w.view();
  assert.deepEqual(view.added, []);
  assert.deepEqual(view.earlier, BOTH);
});

test('an earlier choice can be changed or taken back: one undo line each, the next mock follows, the page stays', async (t) => {
  const w = await remade(t);
  const { page } = await w.view();
  const lines = w.changes();

  const steps: [number, boolean | null, 'mock_part_removed' | 'mock_part_kept' | 'mock_part_cleared', unknown[]][] = [
    [0, false, 'mock_part_removed', [entry(0, TIMER, false), entry(1, SHARE, false)]],
    [1, true, 'mock_part_kept', [entry(0, TIMER, false), entry(1, SHARE, true)]],
    [0, null, 'mock_part_cleared', [entry(0, TIMER, null), entry(1, SHARE, true)]],
  ];
  for (const [i, [n, kept, code, list]] of steps.entries()) {
    const r = await w.change(n, kept);
    const changeId = r.headers.get('x-change-id')!;
    assert.deepEqual(r.json, { changeId, note: words(code, { part: `earlier:${n}` }) });
    assert.equal(w.changes(), lines + i + 1);
    assert.deepEqual(await earlier(w), list);
    assert.equal((await w.view()).page, page);
  }

  const same = await w.change(0, null);
  assert.deepEqual(same.json, { changeId: null, note: words('mock_part_same') });
  assert.equal(same.headers.get('x-change-id'), null);
  assert.equal(w.changes(), lines + steps.length);

  // The timer is neither now, the share button is kept.
  assert.deepEqual(told(await w.make(NOTHING_ADDED)), [[SHARE], []]);
  assert.deepEqual(await earlier(w), [entry(0, SHARE, true)]);
  await w.change(0, false);
  assert.deepEqual(told(await w.make(NOTHING_ADDED)), [[], [SHARE]]);
  await w.change(0, null);
  assert.deepEqual(told(await w.make(NOTHING_ADDED)), [[], []]);
  assert.ok(!('earlier' in await w.view()));
});

test('Undo puts an earlier choice back, also the Undo of the Undo, until a newer mock is asked for', async (t) => {
  const w = await remade(t);
  const removal = (await w.change(0, false)).headers.get('x-change-id')!;
  const other = (await w.change(1, null)).headers.get('x-change-id')!;

  const undone = await w.undo(removal);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await earlier(w), [entry(0, TIMER, true), entry(1, SHARE, null)], 'the other choice is left alone');
  const redone = await w.undo(undone.json.changeId);
  assert.equal(redone.status, 200, JSON.stringify(redone.json));
  assert.deepEqual(await earlier(w), [entry(0, TIMER, false), entry(1, SHARE, null)]);
  assertRefused(await w.undo(removal), 409, 'undo_already', { table: 'start_mock' });

  await w.post('mock', {});
  assertRefused(await w.undo(other), 409, 'undo_changed_since', { table: 'start_mock' });
  assertRefused(await w.undo(redone.json.changeId), 409, 'undo_changed_since', { table: 'start_mock' });
});

test('a thing the new mock lists as added again is decided on its row, not in the earlier list', async (t) => {
  const w = await world(t);
  await w.make();
  await w.choose('timer', true);
  await w.choose('share', false);
  await w.make(TIMER_AGAIN);
  assert.deepEqual(await earlier(w), [entry(1, SHARE, false)], 'the place of the other does not move');
  assertRefused(await w.send({ earlier: 0, kept: false }), 404, 'mock_no_part');

  // Not decided on its row yet: the next mock is told what was chosen before.
  assert.deepEqual(told(await w.make(TIMER_AGAIN)), [[TIMER], [SHARE]]);
  await w.choose('timer', false);
  assert.deepEqual(told(await w.make(NOTHING_ADDED)), [[], [SHARE, TIMER]]);
});

test('every refusal of an earlier choice has its status, code and both wordings, and changes nothing', async (t) => {
  const check = async (w: World, body: unknown, status: number, code: string) => {
    const state = () => JSON.stringify([all(w.s.db, 'SELECT id, state, payload FROM jobs ORDER BY rowid'), w.changes()]);
    const before = state();
    assertRefused(await w.send(body), status, code);
    assert.equal(state(), before, `${code}: ${JSON.stringify(body)}`);
  };

  const first = await world(t);
  await first.make();
  await check(first, { earlier: 0, kept: true }, 404, 'mock_no_part');

  const w = await remade(t);
  for (const n of [2, -1, 0.5]) await check(w, { earlier: n, kept: false }, 404, 'mock_no_part');
  for (const body of [
    { earlier: '0', kept: false }, { earlier: null, kept: false }, { earlier: 0 }, { earlier: 0, kept: 'no' },
    { part: 'timer', earlier: 0, kept: false }, { earlier: 0, kept: false, other: 1 },
  ]) await check(w, body, 400, 'mock_bad_request');

  await w.change(0, false);
  await w.post('mock', {});
  await check(w, { earlier: 0, kept: true }, 409, 'mock_not_done');
  assert.ok(!('earlier' in await w.view()), 'no list while the mock is not done');

  const done = await remade(t);
  const late = (await done.change(0, false)).headers.get('x-change-id')!;
  done.s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(done.id);
  await check(done, { earlier: 0, kept: true }, 409, 'mock_project_ready');
  assertRefused(await done.undo(late), 409, 'mock_project_ready');
});

test('a kept earlier thing is in the promises and in the plan, and in neither once removed or taken back', async (t) => {
  const w = await remade(t);
  const screens = ['Recipes', 'Add a recipe'];
  assert.deepEqual(await w.write(), [...screens, TIMER]);
  assert.deepEqual(await w.aiParts(), [TIMER]);

  for (const kept of [false, null]) {
    await w.change(0, kept);
    assert.deepEqual(await w.write(), screens, String(kept));
    assert.deepEqual(await w.aiParts(), [], String(kept));
  }
  // One that was removed before and is kept now counts too.
  await w.change(1, true);
  await w.change(0, true);
  assert.deepEqual(await w.write(), [...screens, TIMER, SHARE]);
  assert.deepEqual(await w.aiParts(), [TIMER, SHARE]);

  await w.post('confirm', {});
  assert.deepEqual(
    all<{ text: string; asked_by: string }>(w.s.db, "SELECT text, asked_by FROM plan_items WHERE kind='part' AND text IN (?,?) ORDER BY rank", TIMER, SHARE)
      .map((i) => [i.text, i.asked_by]),
    [[TIMER, 'ai'], [SHARE, 'ai']],
  );
});

test('a change of what an earlier mock left in the app marks the promises as written before it, until it is undone', async (t) => {
  const w = await remade(t);
  await w.write();
  const outdated = async () => (await w.s.call('GET', `/api/projects/${w.id}/promises`)).json.outdated as boolean;
  const confirm = async () => (await w.s.call('GET', `/api/projects/${w.id}/confirm`)).json.state as string;

  // The kept one removed or taken back, and the removed one kept.
  for (const [n, kept] of [[0, false], [0, null], [1, true]] as const) {
    const changeId = (await w.change(n, kept)).headers.get('x-change-id')!;
    assert.deepEqual([await outdated(), await confirm()], [true, 'not_ready'], `${n} ${kept}`);
    assertRefused(await w.s.call('POST', `/api/projects/${w.id}/confirm`, {}), 409, 'confirm_outdated');
    assert.equal((await w.undo(changeId)).status, 200);
    assert.deepEqual([await outdated(), await confirm()], [false, 'ready'], `${n} ${kept} undone`);
  }
  // Removed or neither: the app holds it in neither case.
  await w.change(1, null);
  assert.deepEqual([await outdated(), await confirm()], [false, 'ready']);

  // A list that still waits is not handed out with what was chosen before.
  await w.post('promises', {});
  const changeId = (await w.change(0, false)).headers.get('x-change-id')!;
  assert.equal(w.claim(), null);
  const waiting = (await w.s.call('GET', `/api/projects/${w.id}/promises`)).json;
  assert.deepEqual([waiting.state, waiting.wait], ['waiting', words('promises_wait_changed')]);
  assert.equal((await w.undo(changeId)).status, 200);
  assert.deepEqual(promptData(w.claim().payload as unknown as PromisesPayload).kept, ['Recipes', 'Add a recipe', TIMER]);
});

test('a new round of the start talk starts with no earlier entries', async (t) => {
  const w = await remade(t);
  await w.change(0, false);
  await w.toLook('A list of chores');
  assert.deepEqual(told(await w.make(NOTHING_ADDED)), [[], []]);
  assert.ok(!('earlier' in await w.view()));
});
