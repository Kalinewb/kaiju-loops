// A project's plan items: what the app has, what it promises and what is left out. Only the owner drops one, an agent can
// only suggest it, every change can be undone, and a project holds at most 200 open lines of at most 300 characters.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { undo } from '../server/changes.ts';
import { addPlanItems, suggestDrop } from '../server/engine/plan-items.ts';
import { PLAN_ITEM_REFUSAL_CODES, words } from '../shared/words.ts';
import type { NewPlanItem, PlanItem } from '../shared/plan.ts';
import { all, joinMachine, one, seedProject, T0 } from './helpers/engine.ts';
import { frames, setup } from './helpers/server.ts';

const BY = { actor: 'owner', via: 'login' };
const LIST = '/api/projects/p1/plan-items';

async function start(t: TestContext) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  await s.login();
  const published: string[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { published.push(m.topic); return publish(m); };
  const ctx = { db: s.db, publish: (m: { topic: string }) => { published.push(m.topic); }, now: () => T0 };
  const add = async (text: string, kind = 'part', slice: number | null = kind === 'part' ? 1 : null): Promise<string> => {
    const r = await s.call('POST', LIST, { kind, text, ...(slice === null ? {} : { slice }) });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.id;
  };
  const list = async () => (await s.call('GET', LIST)).json as { items: PlanItem[]; dropped: PlanItem[] };
  const texts = async () => (await list()).items.map((i) => i.text);
  const state = (id: string) => one<{ state: string }>(s.db, 'SELECT state FROM plan_items WHERE id=?', id).state;
  const lines = () => one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM changes').n;
  const undoIt = async (changeId: string) => {
    const r = await s.call('POST', `/api/undo/${changeId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const fill = (n: number) => addPlanItems(ctx, 'p1', Array.from({ length: n }, (_, i): NewPlanItem => ({ kind: 'part', text: `Item ${i}`, askedBy: 'ai', slice: 1 })), BY);
  return { ...s, ctx, published, add, list, texts, state, lines, undoIt, fill };
}

function refused(r: { status: number; json: any }, status: number, code: string, params = {}) {
  const w = words(code, params);
  assert.deepEqual([r.status, r.json.code, r.json.error, r.json.tech], [status, code, w.plain, w.tech]);
}

test('a new item is the owner\'s, open and without a suggestion, and the list goes by slice and place', async (t) => {
  const s = await start(t);
  assert.deepEqual(await s.list(), { items: [], dropped: [] });
  const notIn = await s.add('No accounts', 'not_included');
  await s.add('Never loses a note', 'promise');
  await s.add('Search', 'part', 2);
  await s.add('  Write\n a   note ', 'part', 1);
  await s.add('Saves within a second', 'promise', 1);
  const { items, dropped } = await s.list();
  assert.deepEqual(items.map((i) => [i.text, i.kind, i.slice]), [
    ['Write a note', 'part', 1], ['Saves within a second', 'promise', 1], ['Search', 'part', 2], ['No accounts', 'not_included', null], ['Never loses a note', 'promise', null],
  ]);
  assert.deepEqual(dropped, []);
  assert.deepEqual(items.find((i) => i.id === notIn), {
    id: notIn, projectId: 'p1', kind: 'not_included', text: 'No accounts', askedBy: 'owner', slice: null, state: 'open', dropSuggested: null,
    createdAt: items.find((i) => i.id === notIn)!.createdAt,
  });
  // The project's key names it too.
  assert.equal((await s.call('GET', '/api/projects/N/plan-items')).json.items.length, 5);
  refused(await s.call('GET', '/api/projects/nope/plan-items'), 404, 'refusal_project_gone');
});

test('every change is one undo line, names it, and tells the open Plan', async (t) => {
  const s = await start(t);
  const stream = frames(await s.open('/api/stream'));
  t.after(() => stream.close());
  const a = await s.add('A');
  await s.add('B');
  const changes: [string, string, unknown?][] = [
    ['PATCH', `/api/plan-items/${a}`, { text: 'A2' }], ['POST', `/api/plan-items/${a}/move`, { dir: 'down' }],
    ['POST', `/api/plan-items/${a}/drop`], ['POST', `/api/plan-items/${a}/open`],
  ];
  for (const [method, path, body] of changes) {
    const before = s.lines();
    s.published.length = 0;
    const r = await s.call(method, path, body);
    assert.equal(r.status, 200, `${method} ${path}`);
    assert.equal(r.headers.get('x-change-id'), r.json.changeId);
    assert.equal(s.lines(), before + 1, `${method} ${path}`);
    assert.deepEqual(s.published, ['plan'], `${method} ${path}`);
  }
  assert.deepEqual((await stream.message()).message, { topic: 'plan' });
});

test('change the text or the slice: Undo puts back only what was changed', async (t) => {
  const s = await start(t);
  const a = await s.add('A');
  await s.add('B', 'part', 2);
  const renamed = (await s.call('PATCH', `/api/plan-items/${a}`, { text: 'A, renamed' })).json.changeId;
  const resliced = (await s.call('PATCH', `/api/plan-items/${a}`, { slice: 2 })).json.changeId;
  assert.deepEqual(await s.texts(), ['B', 'A, renamed'], 'it joins the end of its new slice');
  // The older change of the text can be undone on its own, and the slice stays.
  await s.undoIt(renamed);
  assert.deepEqual(await s.texts(), ['B', 'A']);
  const back = await s.undoIt(resliced);
  assert.deepEqual((await s.list()).items.map((i) => [i.text, i.slice]), [['A', 1], ['B', 2]]);
  await s.undoIt(back);
  assert.deepEqual(await s.texts(), ['B', 'A']);
  const same = await s.call('PATCH', `/api/plan-items/${a}`, { text: 'A', slice: 2 });
  assert.deepEqual([same.json.changeId, same.json.note.code, same.headers.get('x-change-id')], [null, 'plan_item_same', null]);
});

test('move up and down within a slice; the ends stay, and Undo puts the order back', async (t) => {
  const s = await start(t);
  const a = await s.add('A');
  const b = await s.add('B');
  await s.add('C');
  await s.add('Later', 'part', 2);
  const moved = await s.call('POST', `/api/plan-items/${b}/move`, { dir: 'up' });
  assert.equal(moved.json.note.plain, 'Moved up.');
  assert.deepEqual(await s.texts(), ['B', 'A', 'C', 'Later']);
  await s.undoIt(moved.json.changeId);
  assert.deepEqual(await s.texts(), ['A', 'B', 'C', 'Later']);
  for (const [id, dir, end] of [[a, 'up', 'first'], [(await s.list()).items[2].id, 'down', 'last']]) {
    const stays = await s.call('POST', `/api/plan-items/${id}/move`, { dir });
    assert.deepEqual([stays.json.changeId, stays.json.note.plain], [null, `This is already the ${end} one.`]);
  }
  // A dropped item is stepped over.
  await s.call('POST', `/api/plan-items/${b}/drop`);
  await s.call('POST', `/api/plan-items/${a}/move`, { dir: 'down' });
  assert.deepEqual(await s.texts(), ['C', 'A', 'Later']);
  refused(await s.call('POST', `/api/plan-items/${b}/move`, { dir: 'up' }), 409, 'plan_item_is_dropped');
});

test('without a slice, promises and what is not included move among their own kind', async (t) => {
  const s = await start(t);
  await s.add('P1', 'promise');
  const n = await s.add('N1', 'not_included');
  const p = await s.add('P2', 'promise');
  assert.equal((await s.call('POST', `/api/plan-items/${n}/move`, { dir: 'up' })).json.note.code, 'plan_item_at_end');
  await s.call('POST', `/api/plan-items/${p}/move`, { dir: 'up' });
  assert.deepEqual(await s.texts(), ['P2', 'N1', 'P1']);
});

test('drop and open again, apart in the list, and Undo takes each back', async (t) => {
  const s = await start(t);
  const a = await s.add('A');
  await s.add('B');
  const drop = await s.call('POST', `/api/plan-items/${a}/drop`);
  assert.equal(drop.json.note.code, 'plan_item_dropped');
  const { items, dropped } = await s.list();
  assert.deepEqual([items.map((i) => i.text), dropped.map((i) => [i.text, i.state])], [['B'], [['A', 'dropped']]]);
  assert.equal((await s.call('POST', `/api/plan-items/${a}/drop`)).json.changeId, null);
  const redo = await s.undoIt(drop.json.changeId);
  assert.equal(s.state(a), 'open');
  await s.undoIt(redo);
  assert.equal(s.state(a), 'dropped');
  const open = await s.call('POST', `/api/plan-items/${a}/open`);
  assert.equal(open.json.note.code, 'plan_item_opened');
  assert.deepEqual(await s.texts(), ['A', 'B'], 'it keeps its place');
  assert.equal((await s.call('POST', `/api/plan-items/${a}/open`)).json.changeId, null);
  await s.undoIt(open.json.changeId);
  assert.equal(s.state(a), 'dropped');
});

test('only the owner drops: read and operate tokens are refused, and Undo is no way round it', async (t) => {
  const s = await start(t);
  const a = await s.add('A');
  const operate = await s.makeToken('operate');
  const read = await s.makeToken('read');

  refused(await s.withToken(operate, 'POST', `/api/plan-items/${a}/drop`), 403, 'plan_item_drop_owner_only');
  assert.equal((await s.withToken(read, 'POST', `/api/plan-items/${a}/drop`)).status, 403);
  const machine = joinMachine(s.db, 'Other').token;
  assert.equal((await s.withToken(machine, 'POST', `/api/plan-items/${a}/drop`)).status, 403, 'a machine\'s token, which is what runs the AI');
  assert.equal(s.state(a), 'open');
  assert.equal(s.lines(), 1, 'the add only: the refusals record nothing');

  // The owner drops it. An operate token may open it again, but cannot take that back: it would drop the item.
  const drop = (await s.call('POST', `/api/plan-items/${a}/drop`)).json.changeId;
  const open = (await s.withToken(operate, 'POST', `/api/plan-items/${a}/open`)).json.changeId;
  const noUndo = await s.withToken(operate, 'POST', `/api/undo/${open}`);
  refused(noUndo, 403, 'undo_needs_full', { table: 'plan_item_state' });
  assert.match(noUndo.json.error, /drop something from the plan/);
  assert.equal(s.state(a), 'open');
  // Nor can it redo a drop the owner took back.
  await s.undoIt(open);
  assert.equal(s.state(a), 'dropped');
  const takenBack = await s.undoIt(drop);
  assert.equal((await s.withToken(operate, 'POST', `/api/undo/${takenBack}`)).status, 403);
  assert.equal(s.state(a), 'open');
  // A change an operate token makes itself stays its own to undo.
  const edit = (await s.withToken(operate, 'PATCH', `/api/plan-items/${a}`, { slice: 2 })).json.changeId;
  assert.equal((await s.withToken(operate, 'POST', `/api/undo/${edit}`)).status, 200);

  // A full token is the owner's level.
  const full = await s.makeToken('full');
  assert.equal((await s.withToken(full, 'POST', `/api/plan-items/${a}/drop`)).status, 200);
  assert.equal(s.state(a), 'dropped');
});

test('an agent\'s suggestion to drop is stored with its reason and never changes the state', async (t) => {
  const s = await start(t);
  const { ids: [a], changeId } = addPlanItems(s.ctx, 'p1', [{ kind: 'part', text: 'Export', askedBy: 'ai', slice: 2 }], BY);
  assert.ok(changeId);
  s.published.length = 0;
  const first = suggestDrop(s.ctx, a, '  Nobody asked\n for it ');
  assert.ok(first.changeId);
  assert.deepEqual(s.published, ['plan']);
  let [item] = (await s.list()).items;
  assert.deepEqual([item.state, item.dropSuggested, item.askedBy], ['open', 'Nobody asked for it', 'ai']);
  assert.deepEqual(one(s.db, 'SELECT actor, via FROM changes WHERE id=?', first.changeId), Object.assign(Object.create(null), { actor: 'system', via: 'engine' }));
  // Nothing to store: the same again, no reason, no such item.
  for (const [id, why] of [[a, 'Nobody asked for it'], [a, '  '], ['nope', 'Because']]) assert.equal(suggestDrop(s.ctx, id, why).changeId, null);
  const second = suggestDrop(s.ctx, a, 'x'.repeat(400));
  assert.equal((await s.list()).items[0].dropSuggested!.length, 300);
  await s.undoIt(second.changeId!);
  assert.equal((await s.list()).items[0].dropSuggested, 'Nobody asked for it');
  await s.undoIt(first.changeId!);
  [item] = (await s.list()).items;
  assert.deepEqual([item.state, item.dropSuggested], ['open', null]);
  // A dropped or a done item takes none and keeps its state.
  for (const state of ['dropped', 'done']) {
    s.db.prepare('UPDATE plan_items SET state=? WHERE id=?').run(state, a);
    assert.equal(suggestDrop(s.ctx, a, 'Why not').changeId, null);
    assert.equal(s.state(a), state);
  }
});

test('a list is added whole, in order, as one undo line', async (t) => {
  const s = await start(t);
  await s.add('Mine');
  const before = s.lines();
  s.published.length = 0;
  const items: NewPlanItem[] = [
    { kind: 'part', text: 'Write a note', askedBy: 'owner', slice: 1 }, { kind: 'part', text: 'Tags', askedBy: 'ai', slice: 1 },
    { kind: 'promise', text: 'Works without internet', askedBy: 'ai' }, { kind: 'not_included', text: 'Sharing', askedBy: 'owner', slice: null },
  ];
  const { ids, changeId } = addPlanItems(s.ctx, 'p1', items, BY);
  assert.equal(ids.length, 4);
  assert.equal(s.lines(), before + 1);
  assert.deepEqual(s.published, ['plan']);
  assert.deepEqual((await s.list()).items.map((i) => [i.text, i.askedBy]), [['Mine', 'owner'], ['Write a note', 'owner'], ['Tags', 'ai'], ['Works without internet', 'ai'], ['Sharing', 'owner']]);
  const redo = await s.undoIt(changeId!);
  assert.deepEqual(await s.texts(), ['Mine']);
  await s.undoIt(redo);
  assert.deepEqual(await s.texts(), ['Mine', 'Write a note', 'Tags', 'Works without internet', 'Sharing']);

  // One item that is not right stops the whole list.
  const lines = s.lines();
  assert.throws(() => addPlanItems(s.ctx, 'p1', [items[0], { kind: 'part', text: '', askedBy: 'ai', slice: 1 }], BY), { status: 400 });
  assert.throws(() => addPlanItems(s.ctx, 'nope', items, BY), { status: 404 });
  assert.deepEqual(addPlanItems(s.ctx, 'p1', [], BY), { ids: [], changeId: null });
  assert.equal(s.lines(), lines);
  assert.equal((await s.list()).items.length, 5);
});

test('Undo of an add takes the item away, but not one that was changed or dropped since', async (t) => {
  const s = await start(t);
  const added = await s.call('POST', LIST, { kind: 'part', text: 'A', slice: 1 });
  const b = await s.add('B');
  // A later move of it does not stand in the way.
  await s.call('POST', `/api/plan-items/${b}/move`, { dir: 'up' });
  await s.undoIt(added.json.changeId);
  assert.deepEqual(await s.texts(), ['B']);
  const c = await s.call('POST', LIST, { kind: 'part', text: 'C', slice: 1 });
  await s.call('POST', `/api/plan-items/${c.json.id}/drop`);
  const no = await s.call('POST', `/api/undo/${c.json.changeId}`);
  refused(no, 409, 'undo_changed_since', { table: 'plan_item_adds' });
  assert.equal(s.state(c.json.id), 'dropped');
});

test('a line is at most 300 characters', async (t) => {
  const s = await start(t);
  const a = await s.add('x'.repeat(300));
  // Counted as characters: a sign outside the basic set is one.
  await s.add('𝄞'.repeat(300));
  refused(await s.call('POST', LIST, { kind: 'promise', text: 'x'.repeat(301) }), 400, 'plan_item_text_long', { limit: 300 });
  refused(await s.call('PATCH', `/api/plan-items/${a}`, { text: 'x'.repeat(301) }), 400, 'plan_item_text_long', { limit: 300 });
  assert.equal((await s.list()).items.length, 2);
});

test('a project holds at most 200 open items, however one would be added', async (t) => {
  const s = await start(t);
  const { ids, changeId } = s.fill(199);
  assert.throws(() => s.fill(2), { status: 409 }, 'a list that does not fit is refused whole');
  const last = await s.call('POST', LIST, { kind: 'promise', text: 'The 200th' });
  assert.equal(last.status, 201);
  refused(await s.call('POST', LIST, { kind: 'promise', text: 'One too many' }), 409, 'plan_items_full', { limit: 200 });
  // A dropped or done item makes room, and then cannot come back into a full plan.
  const drop = (await s.call('POST', `/api/plan-items/${ids[0]}/drop`)).json.changeId;
  s.db.prepare("UPDATE plan_items SET state='done' WHERE id=?").run(ids[1]);
  await s.add('Takes the room');
  await s.add('And the other');
  for (const id of [ids[0], ids[1]]) refused(await s.call('POST', `/api/plan-items/${id}/open`), 409, 'plan_items_full', { limit: 200 });
  refused(await s.call('POST', `/api/undo/${drop}`), 409, 'plan_items_full', { limit: 200 });
  assert.equal(s.state(ids[0]), 'dropped');
  assert.ok(changeId);
});

test('Undo does not put a removed list back past the limit', async (t) => {
  const s = await start(t);
  const redo = await s.undoIt(s.fill(150).changeId!);
  s.fill(60);
  refused(await s.call('POST', `/api/undo/${redo}`), 409, 'plan_items_full', { limit: 200 });
  assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM plan_items').n, 60);
});

test('what is not right is refused in both wordings and changes nothing', async (t) => {
  const s = await start(t);
  const part = await s.add('A');
  const out = await s.add('Out', 'not_included');
  const before = [all(s.db, 'SELECT * FROM plan_items ORDER BY rank'), s.lines()];
  const cases: [string, string, unknown, number, string][] = [
    ['POST', LIST, { kind: 'wish', text: 'x' }, 400, 'plan_item_bad_kind'],
    ['POST', LIST, { kind: 'part', slice: 1 }, 400, 'plan_item_no_text'],
    ['POST', LIST, { kind: 'part', text: '  \n ', slice: 1 }, 400, 'plan_item_no_text'],
    ['POST', LIST, { kind: 'part', text: 'x' }, 400, 'plan_item_bad_slice'],
    ['POST', LIST, { kind: 'part', text: 'x', slice: 0 }, 400, 'plan_item_bad_slice'],
    ['POST', LIST, { kind: 'part', text: 'x', slice: 1.5 }, 400, 'plan_item_bad_slice'],
    ['POST', LIST, { kind: 'promise', text: 'x', slice: '1' }, 400, 'plan_item_bad_slice'],
    ['POST', LIST, { kind: 'not_included', text: 'x', slice: 1 }, 400, 'plan_item_bad_slice'],
    ['POST', '/api/projects/nope/plan-items', { kind: 'promise', text: 'x' }, 404, 'refusal_project_gone'],
    ['PATCH', `/api/plan-items/${part}`, {}, 400, 'plan_item_no_text'],
    ['PATCH', `/api/plan-items/${part}`, { slice: null }, 400, 'plan_item_bad_slice'],
    ['PATCH', `/api/plan-items/${out}`, { slice: 2 }, 400, 'plan_item_bad_slice'],
    ['PATCH', '/api/plan-items/nope', { text: 'x' }, 404, 'plan_item_gone'],
    ['POST', `/api/plan-items/${part}/move`, { dir: 'left' }, 400, 'plan_item_bad_direction'],
    ['POST', '/api/plan-items/nope/move', { dir: 'up' }, 404, 'plan_item_gone'],
    ['POST', '/api/plan-items/nope/drop', undefined, 404, 'plan_item_gone'],
    ['POST', '/api/plan-items/nope/open', undefined, 404, 'plan_item_gone'],
  ];
  for (const [method, path, body, status, code] of cases) refused(await s.call(method, path, body), status, code, code === 'plan_item_text_long' ? { limit: 300 } : {});
  assert.deepEqual([all(s.db, 'SELECT * FROM plan_items ORDER BY rank'), s.lines()], before);
  for (const code of PLAN_ITEM_REFUSAL_CODES) assert.match(words(code).plain, /Nothing was changed\.$/, code);
});

test('a project that has plan items is not removed by undoing its creation', async (t) => {
  const s = await start(t);
  const made = await s.call('POST', '/api/projects', { name: 'Paper' });
  assert.equal(made.status, 201);
  const id = one<{ id: string }>(s.db, "SELECT id FROM projects WHERE name='Paper'").id;
  addPlanItems(s.ctx, id, [{ kind: 'promise', text: 'Works offline', askedBy: 'owner' }], BY);
  refused(await s.call('POST', `/api/undo/${made.headers.get('x-change-id')}`), 409, 'project_has_work', { kept: 'plan' });
  assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM plan_items WHERE project_id=?', id).n, 1);
});

test('undo of a list whose project is gone says so', async (t) => {
  const s = await start(t);
  const { changeId } = s.fill(1);
  const { changeId: redo } = undo(s.db, changeId!);
  s.db.exec('PRAGMA foreign_keys=OFF');
  s.db.exec("DELETE FROM projects WHERE id='p1'");
  s.db.exec('PRAGMA foreign_keys=ON');
  assert.throws(() => undo(s.db, redo), { status: 409, message: words('restore_need_gone').plain });
});
