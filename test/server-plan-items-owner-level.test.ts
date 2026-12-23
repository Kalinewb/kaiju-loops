// Only the owner changes what a plan item says (a login, or a full access token), and Undo is no way round that: not for
// a change of text, and not for taking a whole confirmed list out of the plan. A change of slice stays an operate
// token's, and so does taking back the one item it added itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { record, undo } from '../server/changes.ts';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { PLAN_ITEM_REFUSAL_CODES, words } from '../shared/words.ts';
import type { NewPlanItem } from '../shared/plan.ts';
import { all, joinMachine, one, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const LIST = '/api/projects/p1/plan-items';
const PROMISE = 'Never loses a note';
const TWO: NewPlanItem[] = [
  { kind: 'part', text: 'Write a note', askedBy: 'owner', slice: 1 },
  { kind: 'promise', text: PROMISE, askedBy: 'ai' },
];

type Reply = { status: number; json: any };

async function start(t: TestContext) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  await s.login();
  const operate = await s.makeToken('operate');
  const full = await s.makeToken('full');
  const ctx = { db: s.db, publish: () => {}, now: () => T0 };
  const asOperate = (method: string, path: string, body?: unknown) => s.withToken(operate, method, path, body);
  const asFull = (method: string, path: string, body?: unknown) => s.withToken(full, method, path, body);
  /** The change id of a call that has to work. */
  const done = async (reply: Promise<Reply>): Promise<string> => {
    const r = await reply;
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    assert.ok(r.json.changeId, JSON.stringify(r.json));
    return r.json.changeId;
  };
  const add = async (text = PROMISE, call = s.call): Promise<{ id: string; changeId: string }> => {
    const r = await call('POST', LIST, { kind: 'part', text, slice: 1 });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json;
  };
  /** The items and the undo log: what a refusal must leave as it was. */
  const stored = () => [all(s.db, 'SELECT * FROM plan_items ORDER BY rowid'), all(s.db, 'SELECT id, undone_by FROM changes ORDER BY rowid')];
  const texts = () => all<{ text: string }>(s.db, 'SELECT text FROM plan_items ORDER BY rank').map((i) => i.text);
  const item = (id: string) => one<{ text: string; slice: number }>(s.db, 'SELECT text, slice FROM plan_items WHERE id=?', id);
  const undoPath = (changeId: string) => `/api/undo/${changeId}`;
  return { ...s, ctx, operate, asOperate, asFull, done, add, stored, texts, item, undoPath };
}

/** The refusal of an Undo to an operate token: both wordings and the two fields, and nothing moved. */
async function undoRefused(s: Awaited<ReturnType<typeof start>>, changeId: string, table: string, says: RegExp, token = s.operate) {
  const before = s.stored();
  const r = await s.withToken(token, 'POST', s.undoPath(changeId));
  const w = words('undo_needs_full', { table });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.deepEqual(r.json, { error: w.plain, code: 'undo_needs_full', tech: w.tech, needs_scope: 'full', token_scope: 'operate' });
  assert.match(w.plain, says);
  assert.deepEqual(s.stored(), before);
}

const EDIT = /^This token cannot undo that\. Only you, or an access token for "Everything", can change what the plan says\. Nothing was changed\.$/;
const ADDS = /^This token cannot undo that\. Only you, or an access token for "Everything", can take this out of the plan or put it back\. Nothing was changed\.$/;

test('an operate token cannot send a text, changed or not, alone or with a slice; the owner and a full token can', async (t) => {
  const s = await start(t);
  const { id } = await s.add();
  const before = s.stored();
  const w = words('plan_item_text_owner_only');
  for (const body of [{ text: 'x' }, { text: PROMISE }, { text: 'x', slice: 2 }, { text: PROMISE, slice: 2 }]) {
    const r = await s.asOperate('PATCH', `/api/plan-items/${id}`, body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.deepEqual(r.json, { error: w.plain, code: 'plan_item_text_owner_only', tech: w.tech, needs_scope: 'full', token_scope: 'operate' });
    assert.deepEqual(s.stored(), before, JSON.stringify(body));
  }
  assert.equal(w.tech, 'plan item text change refused: needs a login or a full token (403)');
  assert.equal(w.plain, 'Only you, or an access token for "Everything", can change what the plan says. Nothing was changed.');
  assert.ok((PLAN_ITEM_REFUSAL_CODES as readonly string[]).includes(w.code));
  await s.done(s.call('PATCH', `/api/plan-items/${id}`, { text: 'By the owner' }));
  assert.equal(s.item(id).text, 'By the owner');
  await s.done(s.asFull('PATCH', `/api/plan-items/${id}`, { text: 'By a full token', slice: 2 }));
  assert.deepEqual({ ...s.item(id) }, { text: 'By a full token', slice: 2 });
});

test('an operate token cannot undo or redo the owner\'s change of a text, but changes and undoes a slice', async (t) => {
  const s = await start(t);
  const { id } = await s.add();
  for (const body of [{ text: 'Keeps notes' }, { text: 'Keeps every note', slice: 2 }]) {
    const edit = await s.done(s.call('PATCH', `/api/plan-items/${id}`, body));
    await undoRefused(s, edit, 'plan_item_edit', EDIT);
    const back = await s.done(s.asFull('POST', s.undoPath(edit)));
    await undoRefused(s, back, 'plan_item_edit', EDIT);
    // Refused for its level, also on the change that is already undone.
    await undoRefused(s, edit, 'plan_item_edit', EDIT);
    await s.done(s.call('POST', s.undoPath(back)));
    assert.equal(s.item(id).text, body.text);
  }
  const resliced = await s.done(s.asOperate('PATCH', `/api/plan-items/${id}`, { slice: 3 }));
  const back = await s.done(s.asOperate('POST', s.undoPath(resliced)));
  assert.equal(s.item(id).slice, 2);
  await s.done(s.asOperate('POST', s.undoPath(back)));
  assert.equal(s.item(id).slice, 3);
});

test('a text change that an operate token made under an older version needs the full level to undo', async (t) => {
  const s = await start(t);
  const { id } = await s.add('New words');
  const old = record(s.db, { actor: 'token', via: 'test operate (operate token)', table: 'plan_item_edit', rowId: id, before: { text: PROMISE }, after: { text: 'New words' } });
  await undoRefused(s, old, 'plan_item_edit', EDIT);
  const back = await s.done(s.call('POST', s.undoPath(old)));
  assert.equal(s.item(id).text, PROMISE);
  await undoRefused(s, back, 'plan_item_edit', EDIT);
});

test('a list is not an operate token\'s to undo or redo, also the one it added itself', async (t) => {
  const s = await start(t);
  // Who the guard records for the operate token of this test.
  const itself = { actor: 'token', via: 'test operate (operate token)' };
  for (const [by, strong] of [[{ actor: 'owner', via: 'login' }, s.call], [itself, s.asFull]] as const) {
    const { changeId } = addPlanItems(s.ctx, 'p1', TWO, by);
    const texts = s.texts();
    await undoRefused(s, changeId!, 'plan_item_adds', ADDS);
    const back = await s.done(strong('POST', s.undoPath(changeId!)));
    assert.equal(s.texts().length, texts.length - 2);
    await undoRefused(s, back, 'plan_item_adds', ADDS);
    await s.done(strong('POST', s.undoPath(back)));
    assert.deepEqual(s.texts(), texts);
  }
});

test('an operate token undoes and redoes the one item it added, not one that somebody else added', async (t) => {
  const s = await start(t);
  const own = await s.add('Mine', s.asOperate);
  const back = await s.done(s.asOperate('POST', s.undoPath(own.changeId)));
  assert.deepEqual(s.texts(), []);
  const again = await s.done(s.asOperate('POST', s.undoPath(back)));
  assert.deepEqual(s.texts(), ['Mine']);
  await s.done(s.asOperate('POST', s.undoPath(again)));
  assert.deepEqual(s.texts(), []);

  const other = await s.makeToken('operate', 'another');
  const byOther = (method: string, path: string, body?: unknown) => s.withToken(other, method, path, body);
  for (const call of [s.call, s.asFull, byOther]) {
    const theirs = await s.add('Theirs', call);
    await undoRefused(s, theirs.changeId, 'plan_item_adds', ADDS);
    const gone = await s.done(call('POST', s.undoPath(theirs.changeId)));
    // Nor may it put back what somebody else took out.
    await undoRefused(s, gone, 'plan_item_adds', ADDS);
  }
  // Its own item, taken out by the owner, is the owner's to put back.
  const mine = await s.add('Taken out', s.asOperate);
  const gone = await s.done(s.call('POST', s.undoPath(mine.changeId)));
  await undoRefused(s, gone, 'plan_item_adds', ADDS);
});

test('a read token and a machine\'s token get nowhere', async (t) => {
  const s = await start(t);
  const { id, changeId } = await s.add();
  const edit = await s.done(s.call('PATCH', `/api/plan-items/${id}`, { text: 'Changed' }));
  const list = addPlanItems(s.ctx, 'p1', TWO, { actor: 'owner', via: 'login' }).changeId!;
  const before = s.stored();
  for (const token of [await s.makeToken('read'), joinMachine(s.db, 'Other').token]) {
    assert.equal((await s.withToken(token, 'PATCH', `/api/plan-items/${id}`, { text: 'x' })).status, 403);
    assert.equal((await s.withToken(token, 'PATCH', `/api/plan-items/${id}`, { slice: 2 })).status, 403);
    for (const line of [changeId, edit, list]) assert.equal((await s.withToken(token, 'POST', s.undoPath(line))).status, 403);
  }
  assert.deepEqual(s.stored(), before);
});

test('a call from inside the server, without a level, is never refused', async (t) => {
  const s = await start(t);
  const { id, changeId: added } = await s.add();
  const edit = await s.done(s.call('PATCH', `/api/plan-items/${id}`, { text: 'Changed' }));
  const back = undo(s.db, edit).changeId;
  assert.equal(s.item(id).text, PROMISE);
  const again = undo(s.db, back).changeId;
  assert.equal(s.item(id).text, 'Changed');
  undo(s.db, again);
  // The add of one item, by the owner, and then a list.
  undo(s.db, undo(s.db, added).changeId);
  assert.deepEqual(s.texts(), [PROMISE]);
  const list = addPlanItems(s.ctx, 'p1', TWO, { actor: 'owner', via: 'login' }).changeId!;
  const gone = undo(s.db, list).changeId;
  assert.equal(s.texts().length, 1);
  undo(s.db, gone);
  assert.equal(s.texts().length, 3);
});
