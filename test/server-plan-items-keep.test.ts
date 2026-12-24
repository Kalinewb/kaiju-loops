// "Keep" is the owner's "no" to an agent's suggestion to drop a plan item: it clears the suggestion and nothing else,
// only for a login or a full access token, and Undo asks for the same level.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { suggestDrop } from '../server/engine/plan-items.ts';
import { PLAN_ITEM_REFUSAL_CODES, words } from '../shared/words.ts';
import { PLAN_WORDS_1, PLAN_WORDS_2, PLAN_WORDS_3, PLAN_WORDS_4 } from '../shared/words-plan.ts';
import { all, joinMachine, one, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const WHY = 'It is the same as another line.';

async function start(t: TestContext) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  await s.login();
  const published: string[] = [];
  const real = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { published.push(m.topic); return real(m); };
  const ctx = { db: s.db, publish: () => {}, now: () => T0 };
  const r = await s.call('POST', '/api/projects/p1/plan-items', { kind: 'part', text: 'Write a note', slice: 2 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id: string = r.json.id;
  const suggest = (why = WHY) => suggestDrop(ctx, id, why).changeId!;
  const row = () => ({ ...one<Record<string, unknown>>(s.db, 'SELECT state, text, slice, rank, drop_suggested FROM plan_items WHERE id=?', id) });
  const stored = () => [all(s.db, 'SELECT * FROM plan_items ORDER BY rowid'), all(s.db, 'SELECT id, undone_by FROM changes ORDER BY rowid')];
  const lines = () => all(s.db, 'SELECT id FROM changes').length;
  const keep = `/api/plan-items/${id}/keep`;
  const undoPath = (changeId: string) => `/api/undo/${changeId}`;
  return { ...s, id, published, suggest, row, stored, lines, keep, undoPath };
}

test('Keep clears the suggestion only, as one line that Undo and Undo of that take back and forth', async (t) => {
  const s = await start(t);
  s.suggest();
  const before = s.row();
  const lines = s.lines();
  s.published.length = 0;
  const r = await s.call('POST', s.keep);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.note, words('plan_item_kept', { id: s.id }));
  assert.equal(r.json.note.plain, 'Kept in the plan.');
  assert.deepEqual(s.row(), { ...before, drop_suggested: null });
  assert.equal(s.lines(), lines + 1);
  assert.equal(one<{ table_name: string }>(s.db, 'SELECT table_name FROM changes WHERE id=?', r.json.changeId).table_name, 'plan_item_suggestion');
  assert.deepEqual(s.published, ['plan']);

  const back = await s.call('POST', s.undoPath(r.json.changeId));
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.deepEqual(s.row(), before);
  assert.equal((await s.call('POST', s.undoPath(back.json.changeId))).status, 200);
  assert.deepEqual(s.row(), { ...before, drop_suggested: null });
});

test('without a suggestion nothing is written or published, and an unknown item is refused', async (t) => {
  const s = await start(t);
  const before = s.stored();
  s.published.length = 0;
  const r = await s.call('POST', s.keep);
  assert.equal(r.status, 200);
  assert.equal(r.json.changeId, null);
  assert.deepEqual(r.json.note, words('plan_item_no_suggestion', { id: s.id }));
  assert.equal(r.json.note.plain, 'Nobody suggested dropping this.');
  const gone = await s.call('POST', '/api/plan-items/nothing/keep');
  assert.equal(gone.status, 404);
  assert.equal(gone.json.code, 'plan_item_gone');
  assert.deepEqual(s.stored(), before);
  assert.deepEqual(s.published, []);
});

test('only a login or a full token keeps, and only they undo a suggestion or a Keep', async (t) => {
  const s = await start(t);
  const suggestion = s.suggest();
  const operate = await s.makeToken('operate');
  const read = await s.makeToken('read');
  const machine = joinMachine(s.db, 'Other').token;
  const full = await s.makeToken('full');
  const nothingMoves = async (path: string) => {
    const before = s.stored();
    for (const token of [operate, read, machine]) assert.equal((await s.withToken(token, 'POST', path)).status, 403, path);
    assert.deepEqual(s.stored(), before);
  };
  await nothingMoves(s.keep);
  const refused = await s.withToken(operate, 'POST', s.keep);
  const w = words('plan_item_keep_owner_only');
  assert.deepEqual(refused.json, { error: w.plain, code: 'plan_item_keep_owner_only', tech: w.tech, needs_scope: 'full', token_scope: 'operate' });
  assert.equal(w.plain, 'Only you, or a full access token, can decide to keep something that was suggested for dropping. Nothing was changed.');
  assert.ok((PLAN_ITEM_REFUSAL_CODES as readonly string[]).includes(w.code));

  await nothingMoves(s.undoPath(suggestion));
  const no = await s.withToken(operate, 'POST', s.undoPath(suggestion));
  assert.equal(no.json.code, 'undo_needs_full');
  assert.match(no.json.error, /can decide to keep something that was suggested for dropping\. Nothing was changed\.$/);

  // A full token takes the suggestion back and puts it there again, then keeps, and undoes the Keep.
  const back = await s.withToken(full, 'POST', s.undoPath(suggestion));
  assert.equal(back.status, 200, JSON.stringify(back.json));
  assert.equal(s.row().drop_suggested, null);
  assert.equal((await s.withToken(full, 'POST', s.undoPath(back.json.changeId))).status, 200);
  const kept = await s.withToken(full, 'POST', s.keep);
  assert.equal(kept.status, 200, JSON.stringify(kept.json));
  await nothingMoves(s.undoPath(kept.json.changeId));
  assert.equal((await s.withToken(full, 'POST', s.undoPath(kept.json.changeId))).status, 200);
  assert.equal(s.row().drop_suggested, WHY);
});

test('a dropped item can be kept, and one opened again shows its suggestion until Keep', async (t) => {
  const s = await start(t);
  s.suggest();
  assert.equal((await s.call('POST', `/api/plan-items/${s.id}/drop`)).status, 200);
  assert.equal((await s.call('POST', `/api/plan-items/${s.id}/open`)).status, 200);
  assert.equal(s.row().drop_suggested, WHY);
  assert.equal((await s.call('POST', `/api/plan-items/${s.id}/drop`)).status, 200);
  assert.equal((await s.call('POST', s.keep)).status, 200);
  assert.equal(s.row().state, 'dropped');
  assert.equal(s.row().drop_suggested, null);
});

test('after Keep an agent can suggest again with a new reason', async (t) => {
  const s = await start(t);
  s.suggest();
  await s.call('POST', s.keep);
  assert.ok(s.suggest('Nobody uses it.'));
  assert.equal(s.row().drop_suggested, 'Nobody uses it.');
});

test('no plain text about plan items says "slice"', () => {
  const codes = Object.keys({ ...PLAN_WORDS_1, ...PLAN_WORDS_2, ...PLAN_WORDS_3, ...PLAN_WORDS_4 }).filter((c) => /^plan_items?_/.test(c));
  assert.ok(codes.includes('plan_item_bad_slice'));
  for (const code of codes) assert.doesNotMatch(words(code as Parameters<typeof words>[0]).plain, /slice/i, code);
});
