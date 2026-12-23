// What "Do the work" says about the plan is true, and the plan's refusals name the level as the person chose it
// ("Everything"), over HTTP through the real app.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { addPlanItems } from '../server/engine/plan-items.ts';
import { TOKEN_LEVELS } from '../shared/token-levels.ts';
import { words } from '../shared/words.ts';
import { joinMachine, one, seedProject, T0 } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const LIST = '/api/projects/p1/plan-items';

async function start(t: TestContext) {
  const s = setup();
  t.after(() => s.close());
  seedProject(s.db, joinMachine(s.db).machine_id);
  await s.login();
  const operate = await s.makeToken('operate');
  const asOperate = (method: string, path: string, body?: unknown) => s.withToken(operate, method, path, body);
  /** An item added by the given caller, which has to work. */
  const add = async (call: typeof asOperate): Promise<string> => {
    const r = await call('POST', LIST, { kind: 'part', text: 'Write a note', slice: 1 });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.id;
  };
  const item = (id: string) => one<{ text: string; slice: number; state: string }>(s.db, 'SELECT text, slice, state FROM plan_items WHERE id=?', id);
  return { ...s, asOperate, add, item };
}

/** A refusal whose plain text names the level "Everything", while the technical text keeps the name the API uses. */
function refused(r: Reply, code: 'plan_item_text_owner_only' | 'plan_item_drop_owner_only' | 'undo_needs_full', table?: string) {
  const w = words(code, { table });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.deepEqual(r.json, { error: w.plain, code, tech: w.tech, needs_scope: 'full', token_scope: 'operate' });
  assert.match(r.json.error, /"Everything"/);
  assert.doesNotMatch(r.json.error, /\bfull\b/i);
  assert.match(r.json.tech, /\bfull\b/);
}

test('"Do the work" adds to the plan and moves an item to another part, but cannot change or drop what it says', async (t) => {
  const s = await start(t);
  const id = await s.add(s.asOperate);
  const moved = await s.asOperate('PATCH', `/api/plan-items/${id}`, { slice: 2 });
  assert.equal(moved.status, 200, JSON.stringify(moved.json));
  refused(await s.asOperate('PATCH', `/api/plan-items/${id}`, { text: 'Something else' }), 'plan_item_text_owner_only');
  refused(await s.asOperate('POST', `/api/plan-items/${id}/drop`), 'plan_item_drop_owner_only');
  assert.deepEqual({ ...s.item(id) }, { text: 'Write a note', slice: 2, state: 'open' });
});

test('Undo of the owner\'s plan changes is refused to "Do the work" with the name "Everything"', async (t) => {
  const s = await start(t);
  const id = await s.add(s.call);
  const changed = await s.call('PATCH', `/api/plan-items/${id}`, { text: 'Write two notes' });
  const dropped = await s.call('POST', `/api/plan-items/${id}/drop`);
  const list = addPlanItems({ db: s.db, publish: () => {}, now: () => T0 }, 'p1', [{ kind: 'promise', text: 'Never loses a note', askedBy: 'ai' }], { actor: 'owner', via: 'login' });
  for (const [changeId, table] of [[dropped.json.changeId, 'plan_item_state'], [changed.json.changeId, 'plan_item_edit'], [list.changeId, 'plan_item_adds']]) {
    assert.ok(changeId, table);
    refused(await s.asOperate('POST', `/api/undo/${changeId}`), 'undo_needs_full', table);
  }
  assert.deepEqual({ ...s.item(id) }, { text: 'Write two notes', slice: 1, state: 'dropped' });
});

test('the line of "Do the work" names the plan, and the other two lines say what they said', () => {
  assert.deepEqual(TOKEN_LEVELS.map((l) => l.line), [
    'Looks at everything except access tokens and safety copies, and changes nothing.',
    "Does everything except access tokens, the password, safety copies, sample data, an AI provider's address or key, adding a machine, and changing or dropping what the plan says.",
    'Does everything you can do.',
  ]);
});
