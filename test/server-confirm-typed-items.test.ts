// Confirming the plan when the owner has typed some of it on Plan already (server/routes/project-confirm.ts): an item of
// the same kind and text is there and is not added a second time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { ConfirmState } from '../shared/confirm.ts';
import type { PlanItem } from '../shared/plan.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const look = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const SCREENS = [
  { id: 'list', title: 'Recipes', html: '<main><h1>Recipes</h1><label for="vm-go-add">Add one</label></main>' },
  { id: 'add', title: 'Add a recipe', html: '<main><div id="timer">Timer</div><div id="share">Share</div></main>' },
];
const MOCK = {
  css: 'body{padding:8px}', screens: SCREENS,
  added: [{ screen: 'add', part: 'timer', text: 'A cooking timer.' }, { screen: 'add', part: 'share', text: 'A share button.' }],
};
const PROMISES = ['You can add a recipe.', 'You can see your recipes.', 'You can remove a recipe.'];
const LEFT_OUT = ['You cannot pay for anything in the app.'];
const answer = (promises = PROMISES, not_included = LEFT_OUT): JobResult => ({ outcome: 'ok', answer: { promises: { promises, not_included } } });
const OWN = 'You can print a recipe on paper.';

/** What a confirmation of `ready` puts into the plan: kind, text, who asked, slice. */
const EXPECTED = [
  ['part', 'Recipes', 'owner', 1],
  ['part', 'Add a recipe', 'owner', 1],
  ['part', 'A cooking timer.', 'ai', 1],
  ...PROMISES.map((t) => ['promise', t, 'ai', null]),
  ['promise', OWN, 'owner', null],
  ...LEFT_OUT.map((t) => ['not_included', t, 'ai', null]),
];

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
  const path = `/api/projects/${id}/confirm`;
  const post = async (url: string, body: unknown) => {
    const r = await s.call('POST', `/api/projects/${id}/${url}`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finish = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  const view = async (): Promise<ConfirmState> => {
    const r = await s.call('GET', path);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as ConfirmState;
  };
  const confirm = (body: unknown = {}) => s.call('POST', path, body);
  /** A confirmation that is taken. */
  const confirmed = async () => {
    const r = await confirm();
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const undo = async (changeId: string) => {
    const r = await s.call('POST', `/api/undo/${changeId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.headers.get('x-change-id')!;
  };
  const mock = async (result: unknown = MOCK) => {
    await post('mock', {});
    finish(claim(), { outcome: 'ok', answer: { mock: result } });
  };
  const choose = (part: string, kept: boolean) => post('mock/parts', { part, kept });
  const write = async (result: JobResult = answer()) => {
    await post('promises', {});
    finish(claim(), result);
  };
  const addLine = async (kind: 'promise' | 'not_included', text: string) => post('promises/lines', { kind, text });
  /** The talk, the drawing, the choice of a look and the mock. */
  const toMock = async () => {
    await post('start-talk', { idea: 'A place for my recipes' });
    finish(claim(), { outcome: 'ok', answer: { questions: [], summary: SUMMARY } });
    await post('looks', {});
    finish(claim(), { outcome: 'ok', answer: { looks: [look('Calm list'), look('Big cards'), look('Dense table')] } });
    await post('looks/choose', { look: 0 });
    await mock();
  };
  const items = () => all<PlanItem & { asked_by: string }>(s.db, 'SELECT id, kind, text, asked_by, slice, state FROM plan_items ORDER BY rank');
  const shown = () => items().map((i) => [i.kind, i.text, i.asked_by, i.slice]);
  const changes = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  return { s, ctx, id, addChange, path, post, claim, finish, view, confirm, confirmed, undo, mock, choose, write, addLine, toMock, items, shown, changes };
}
type World = Awaited<ReturnType<typeof world>>;

/** As `world`, with the timer kept, the share button removed and the promises written, one of them the owner's own. */
async function ready(t: test.TestContext) {
  const w = await world(t);
  await w.toMock();
  await w.choose('timer', true);
  await w.choose('share', false);
  await w.write();
  await w.addLine('promise', OWN);
  return w;
}

/** The owner types an item on Plan. */
const type = async (w: World, kind: 'promise' | 'part', text: string, projectId = w.id) => {
  const r = await w.s.call('POST', `/api/projects/${projectId}/plan-items`, { kind, text, ...(kind === 'part' ? { slice: 1 } : {}) });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.id as string;
};
/** A promise and a part of the list, written with other capitals and spaces. */
const TYPED_PROMISE = '  you CAN   add a Recipe. ';
const TYPED_PART = 'add  A  recipe';
const stored = (text: string) => text.replace(/\s+/g, ' ').trim();
const ofText = (w: World, kind: string, text: string) =>
  w.items().filter((i) => i.kind === kind && stored(i.text).toLowerCase() === text.toLowerCase());

test('what the owner typed is not added a second time', async (t) => {
  const w = await ready(t);
  const promise = await type(w, 'promise', TYPED_PROMISE);
  const part = await type(w, 'part', TYPED_PART);
  const v = await w.view();
  assert.deepEqual([v.state, v.can_confirm, v.missing], ['ready', true, EXPECTED.length - 2]);
  assert.deepEqual(v.items.filter((i) => i.there).map((i) => i.text), ['Add a recipe', PROMISES[0]]);

  const r = await w.confirmed();
  assert.deepEqual(r.json.note, words('confirm_added', { n: EXPECTED.length - 2 }));
  assert.equal(w.items().length, EXPECTED.length);
  assert.deepEqual(ofText(w, 'promise', PROMISES[0]!).map((i) => [i.id, i.text]), [[promise, stored(TYPED_PROMISE)]]);
  assert.deepEqual(ofText(w, 'part', 'Add a recipe').map((i) => [i.id, i.text]), [[part, stored(TYPED_PART)]]);
  assert.equal((await w.view()).state, 'confirmed');
});

test('an item of the same text but another kind does not count', async (t) => {
  const w = await ready(t);
  await type(w, 'part', PROMISES[0]!);
  assert.equal((await w.view()).missing, EXPECTED.length);
  await w.confirmed();
  assert.equal(ofText(w, 'promise', PROMISES[0]!).length, 1);
  assert.equal(w.items().length, EXPECTED.length + 1);
});

test('a typed item that was dropped is there, stays dropped and is not added again', async (t) => {
  const w = await ready(t);
  const id = await type(w, 'promise', TYPED_PROMISE);
  const dropped = await w.s.call('POST', `/api/plan-items/${id}/drop`);
  assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
  assert.equal((await w.view()).missing, EXPECTED.length - 1);
  await w.confirmed();
  assert.deepEqual(ofText(w, 'promise', PROMISES[0]!).map((i) => [i.id, i.state]), [[id, 'dropped']]);
});

test('an item of the same text in another project does not count', async (t) => {
  const w = await ready(t);
  const other = (await w.s.call('POST', '/api/projects', {})).json.id as string;
  await type(w, 'promise', PROMISES[0]!, other);
  assert.equal((await w.view()).missing, EXPECTED.length);
  await w.confirmed();
  assert.equal(w.items().filter((i) => i.text === PROMISES[0]).length, 2); // one in each project
});

test('Undo of the confirmation takes out only what it added', async (t) => {
  const w = await ready(t);
  await type(w, 'promise', TYPED_PROMISE);
  await type(w, 'part', TYPED_PART);
  const typed = w.items();
  const { json } = await w.confirmed();
  await w.undo(json.changeId);
  assert.deepEqual(w.items(), typed);
  assert.equal((await w.view()).missing, EXPECTED.length - 2);
  assert.deepEqual((await w.confirmed()).json.note, words('confirm_added', { n: EXPECTED.length - 2 }));
  assert.equal(w.items().length, EXPECTED.length);
});

test('an item that was confirmed and then reworded or dropped is still not added twice', async (t) => {
  const w = await ready(t);
  await w.confirmed();
  const [first, second] = w.items();
  const reworded = await w.s.call('PATCH', `/api/plan-items/${first!.id}`, { text: 'The list of everything I cook' });
  assert.equal(reworded.status, 200, JSON.stringify(reworded.json));
  const dropped = await w.s.call('POST', `/api/plan-items/${second!.id}/drop`);
  assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
  assert.equal((await w.view()).missing, 0);
  assert.equal((await w.confirmed()).json.changeId, null);
  assert.equal(w.items().length, EXPECTED.length);
});
