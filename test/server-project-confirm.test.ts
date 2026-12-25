// Confirming the plan through the app (server/routes/project-confirm.ts): the screens of the mock, the parts the owner
// kept and the promises become plan items with one undo line. It is still the dry run: no job, loop, task or repository
// is made, and it works only while the project is being set up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { PROJECT_CONFIRM_REFUSAL_CODES } from '../server/routes/project-confirm.ts';
import type { StreamMessage } from '../shared/api.ts';
import type { ConfirmState } from '../shared/confirm.ts';
import { PLAN_ITEMS_OPEN_MAX } from '../shared/plan.ts';
import type { PlanItem } from '../shared/plan.ts';
import type { PromiseLine } from '../shared/promise-list.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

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

/** The answer refuses with this code and its two wordings. */
function assertRefused(r: Reply, status: number, code: string, params: WordParams = {}) {
  const w = words(code, params);
  assert.equal(r.status, status, `${code}: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech, code);
  assert.equal(r.json.error, w.plain, code);
  assert.notEqual(r.json.tech, r.json.error, code);
}

/** What a refusal must leave as it was: the plan, the jobs with what they remember, and the undo log. */
const state = (w: World) => JSON.stringify([w.items(), all(w.s.db, 'SELECT id, state, payload FROM jobs ORDER BY rowid'), w.changes()]);

async function refusedAndUnchanged(w: World, send: () => Promise<Reply>, status: number, code: string, params: WordParams = {}) {
  const before = state(w);
  assertRefused(await send(), status, code, params);
  assert.equal(state(w), before, code);
}

const missing = (v: ConfirmState) => v.items.filter((i) => !i.there).map((i) => i.text);
const assertNotReady = (v: ConfirmState) => assert.deepEqual([v.state, v.can_confirm, v.missing, v.items], ['not_ready', false, 0, []]);

test('nothing can be confirmed before the promises are written', async (t) => {
  const w = await world(t);
  assertNotReady(await w.view());
  await refusedAndUnchanged(w, () => w.confirm(), 409, 'confirm_no_promises');
  await w.toMock();
  await w.choose('timer', true);
  await w.choose('share', false);
  await w.post('promises', {});
  assertNotReady(await w.view()); // asked for, not written yet
  await refusedAndUnchanged(w, () => w.confirm(), 409, 'confirm_no_promises');
  w.finish(w.claim(), { outcome: 'error', detail: 'it stopped' } as unknown as JobResult);
  assertNotReady(await w.view());
  await refusedAndUnchanged(w, () => w.confirm(), 409, 'confirm_no_promises');
});

test('a changed mock makes the promises too old to confirm', async (t) => {
  const w = await ready(t);
  await w.choose('share', true);
  assertNotReady(await w.view());
  await refusedAndUnchanged(w, () => w.confirm(), 409, 'confirm_outdated');
  assert.match(words('confirm_outdated').plain, /Write them again first\./);
});

test('a body with something in it, an unknown project and a project that is set up are refused', async (t) => {
  const w = await ready(t);
  await refusedAndUnchanged(w, () => w.confirm({ all: true }), 400, 'confirm_bad_request');
  assertRefused(await w.s.call('GET', '/api/projects/nothing/confirm'), 404, 'refusal_project_gone');
  assertRefused(await w.s.call('POST', '/api/projects/nothing/confirm', {}), 404, 'refusal_project_gone');
  const patched = await w.s.call('PATCH', `/api/projects/${w.id}`, { name: 'Recipe box', repo_url: 'https://example.com/r.git' });
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  await w.post('finish', undefined);
  const v = await w.view();
  assert.equal(v.can_confirm, false);
  await refusedAndUnchanged(w, () => w.confirm(), 409, 'confirm_project_ready');
  assert.deepEqual(w.items(), []);
});

test('every reason to refuse has two wordings', () => {
  for (const code of [...PROJECT_CONFIRM_REFUSAL_CODES, 'plan_items_full'] as const) {
    const { tech, plain } = words(code);
    assert.ok(tech && plain && tech !== plain, code);
  }
});

test('a confirmation adds the screens, the kept parts, the promises and what is not included, and makes nothing else', async (t) => {
  const w = await ready(t);
  const before = await w.view();
  assert.deepEqual([before.state, before.can_confirm, before.missing], ['ready', true, EXPECTED.length]);
  assert.deepEqual(before.items.map((i) => [i.kind, i.text, i.asked_by, i.there]), EXPECTED.map(([kind, text, by]) => [kind, text, by, false]));
  assert.deepEqual(before.usage, words('confirm_usage_unknown'));
  assert.equal(before.usage.plain, 'Usage: not known yet.');
  assert.equal(before.usage.tech, 'no usage estimate: nothing has been built for this project');

  const made = () => JSON.stringify([
    ...['projects', 'loops', 'goals', 'tasks', 'attempts', 'people'].map((table) => all(w.s.db, `SELECT * FROM ${table} ORDER BY rowid`)),
    all(w.s.db, 'SELECT id, kind, state FROM jobs ORDER BY rowid'),
  ]);
  const untouched = made();
  const topics: string[] = [];
  const publish = w.s.hub.publish.bind(w.s.hub);
  w.s.hub.publish = (m: StreamMessage) => { topics.push(m.topic); return publish(m); };
  const lines = w.changes();

  const r = await w.confirmed();
  assert.ok(r.json.changeId);
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.deepEqual(r.json.note, words('confirm_added', { n: EXPECTED.length }));
  assert.deepEqual(w.shown(), EXPECTED);
  assert.ok(!w.items().some((i) => i.text === 'A share button.'), 'a removed part is never an item');
  assert.equal(w.changes(), lines + 1, 'one undo line');
  assert.equal(made(), untouched);
  assert.deepEqual(topics.sort(), ['loops', 'plan']);

  const after = await w.view();
  assert.deepEqual([after.state, after.can_confirm, after.missing], ['confirmed', false, 0]);
  assert.ok(after.items.every((i) => i.there));
});

test('one Undo takes all of it out again, and its Undo brings the same items back', async (t) => {
  const w = await ready(t);
  const { json } = await w.confirmed();
  const items = w.items();
  const redo = await w.undo(json.changeId);
  assert.deepEqual(w.items(), []);
  const v = await w.view();
  assert.deepEqual([v.state, v.can_confirm, v.missing], ['ready', true, EXPECTED.length]);
  await w.undo(redo);
  assert.deepEqual(w.items(), items);
  assert.equal((await w.view()).state, 'confirmed');

  // Confirmed anew after an Undo, each is there once.
  const last = one<{ id: string }>(w.s.db, 'SELECT id FROM changes WHERE undone_by IS NULL ORDER BY rowid DESC LIMIT 1');
  await w.undo(last.id);
  await w.confirmed();
  assert.deepEqual(w.shown(), EXPECTED);
  assert.equal((await w.view()).state, 'confirmed');
});

test('a second confirmation adds nothing, and after one more promise only that one', async (t) => {
  const w = await ready(t);
  await w.confirmed();
  const before = state(w);
  const again = await w.confirmed();
  assert.equal(again.json.changeId, null);
  assert.equal(again.headers.get('x-change-id'), null);
  assert.deepEqual(again.json.note, words('confirm_nothing'));
  assert.equal(state(w), before);

  const more = 'You can mark a recipe as a favourite.';
  await w.addLine('promise', more);
  const v = await w.view();
  assert.deepEqual([v.state, v.missing, missing(v)], ['ready', 1, [more]]);
  const r = await w.confirmed();
  assert.deepEqual(r.json.note, words('confirm_added', { n: 1 }));
  assert.deepEqual(w.shown().slice(EXPECTED.length), [['promise', more, 'owner', null]]);
});

test('an item reworded or dropped on Plan is not added a second time', async (t) => {
  const w = await ready(t);
  await w.confirmed();
  const [first, second] = w.items();
  const reworded = await w.s.call('PATCH', `/api/plan-items/${first!.id}`, { text: 'The list of everything I cook' });
  assert.equal(reworded.status, 200, JSON.stringify(reworded.json));
  const dropped = await w.s.call('POST', `/api/plan-items/${second!.id}/drop`);
  assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
  assert.equal((await w.view()).state, 'confirmed');
  assert.equal((await w.confirmed()).json.changeId, null);
  assert.equal(w.items().length, EXPECTED.length);
});

test('writing the promises again forgets nothing', async (t) => {
  const w = await ready(t);
  await w.confirmed();
  await w.write();
  assert.equal((await w.view()).state, 'confirmed');
  const fresh = 'You can search your recipes by name.';
  await w.write(answer([...PROMISES, fresh]));
  assert.deepEqual(missing(await w.view()), [fresh]);
  await w.confirmed();
  // A third list, so that what two earlier ones remember is read together.
  await w.write(answer([...PROMISES, fresh]));
  const v = await w.view();
  assert.deepEqual([v.state, v.missing], ['confirmed', 0]);
  assert.equal(w.items().length, EXPECTED.length + 1);
});

test('at the limit of open items nothing is added at all', async (t) => {
  const w = await ready(t);
  const filler = w.s.db.prepare("INSERT INTO plan_items (id, project_id, kind, text, asked_by, rank, created_at) VALUES (?,?,'promise',?,'owner',?,1)");
  // Room for all but one.
  for (let n = 0; n < PLAN_ITEMS_OPEN_MAX - EXPECTED.length + 1; n++) filler.run(`f${n}`, w.id, `Filler number ${n}`, n);
  await refusedAndUnchanged(w, () => w.confirm(), 409, 'plan_items_full', { limit: PLAN_ITEMS_OPEN_MAX });
  assert.equal((await w.view()).missing, EXPECTED.length);
  w.s.db.prepare("DELETE FROM plan_items WHERE id='f0'").run();
  await w.confirmed();
  assert.equal((await w.view()).state, 'confirmed');
});

test('Undo of adding a project with plan items is refused and keeps them', async (t) => {
  const w = await ready(t);
  await w.confirmed();
  const items = w.items();
  assertRefused(await w.s.call('POST', `/api/undo/${w.addChange}`), 409, 'project_has_work', { kept: 'plan' });
  assert.deepEqual(w.items(), items);
  assert.equal((await w.view()).state, 'confirmed');
});

/** What the newest mock lists as added, and the added parts that would go into the plan. */
const added = async (w: World) => ((await w.s.call('GET', `/api/projects/${w.id}/mock`)).json.added as { text: string }[]).map((a) => a.text);
const parts = async (w: World) => (await w.view()).items.filter((i) => i.kind === 'part' && i.asked_by === 'ai').map((i) => i.text);

test('a part kept from an earlier mock stays in, though the new mock does not list it as added', async (t) => {
  const w = await ready(t);
  await w.mock({ ...MOCK, added: [] });
  assert.deepEqual(await added(w), []);
  await w.write();
  assert.deepEqual(await parts(w), ['A cooking timer.']);
});

test('a part kept from an earlier mock and removed in the new one is left out', async (t) => {
  const w = await ready(t);
  await w.mock({ ...MOCK, added: [MOCK.added[0]] });
  await w.choose('timer', false);
  await w.write();
  assert.deepEqual(await parts(w), []);
  await w.confirmed();
  assert.ok(!w.items().some((i) => i.text === 'A cooking timer.'));
});

test('the same kind and text counts once', async (t) => {
  const w = await world(t);
  await w.toMock();
  await w.mock({ ...MOCK, added: [{ screen: 'add', part: 'timer', text: 'recipes' }] });
  await w.choose('timer', true);
  await w.write();
  const v = await w.view();
  assert.deepEqual(v.items.filter((i) => i.kind === 'part').map((i) => [i.text, i.asked_by]), [['Recipes', 'owner'], ['Add a recipe', 'owner']]);
});

test('a line the owner removed from the list is not an item', async (t) => {
  const w = await ready(t);
  const lines = (await w.s.call('GET', `/api/projects/${w.id}/promises`)).json.lines as PromiseLine[];
  const gone = lines.find((l) => l.text === PROMISES[0])!;
  const r = await w.s.call('DELETE', `/api/projects/${w.id}/promises/lines/${gone.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(!(await w.view()).items.some((i) => i.text === PROMISES[0]));
});
