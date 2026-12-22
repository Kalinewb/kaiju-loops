// POST /api/undo/:changeId on a change that needs a full token: adding an AI provider. Only the owner or a full token may
// take it back or redo it; an operate token still undoes ordinary changes.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';
import { record, undo } from '../server/changes.ts';
import { words } from '../shared/words.ts';

const LOCAL = { name: 'Local model', base_url: 'http://127.0.0.1:11434/v1' };

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const listed = async (): Promise<string[]> => (await s.call('GET', '/api/providers')).json.providers.map((p: { id: string }) => p.id);
  const log = () => s.db.prepare('SELECT id, undone_by FROM changes ORDER BY rowid').all().map((r) => ({ ...r }));
  const add = async () => {
    const r = await s.call('POST', '/api/providers/connect', LOCAL);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as { id: string; changeId: string };
  };
  return { s, listed, log, add };
}

function refusedForLevel(r: { status: number; json: any }, scope: string) {
  const w = words('undo_needs_full', { table: 'providers' });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.deepEqual(r.json, { error: w.plain, code: 'undo_needs_full', tech: w.tech, needs_scope: 'full', token_scope: scope });
}

test('the refusal has a technical and a plain wording', () => {
  assert.deepEqual(words('undo_needs_full', { table: 'providers' }), {
    code: 'undo_needs_full',
    tech: 'undo refused: a change of providers needs a full token',
    plain: 'This token cannot undo that. Adding or removing an AI provider needs a "full" token, or you in the app. Nothing was changed.',
  });
  assert.equal(words('undo_needs_full').plain, words('undo_needs_full', { table: 'providers' }).plain);
});

test('an operate token cannot undo the adding of an AI provider', async (t) => {
  const { s, listed, log, add } = await world(t);
  const made = await add();
  const operate = await s.makeToken('operate');
  const before = log();
  refusedForLevel(await s.withToken(operate, 'POST', `/api/undo/${made.changeId}`), 'operate');
  assert.deepEqual(await listed(), [made.id]);
  assert.deepEqual(log(), before);
  assert.deepEqual(before, [{ id: made.changeId, undone_by: null }]);
});

test('an operate token cannot redo it, and is refused for its level even on a change already undone', async (t) => {
  const { s, listed, log, add } = await world(t);
  const made = await add();
  const undone = await s.call('POST', `/api/undo/${made.changeId}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  const operate = await s.makeToken('operate');
  const before = log();
  refusedForLevel(await s.withToken(operate, 'POST', `/api/undo/${undone.json.changeId}`), 'operate');
  refusedForLevel(await s.withToken(operate, 'POST', `/api/undo/${made.changeId}`), 'operate');
  assert.deepEqual(await listed(), []);
  assert.deepEqual(log(), before);
});

for (const who of ['a full token', 'the owner']) {
  test(`${who} can undo and redo the adding of an AI provider`, async (t) => {
    const { s, listed, add } = await world(t);
    const full = who === 'a full token' ? await s.makeToken('full') : '';
    const made = await add();
    const press = (id: string) => (full ? s.withToken(full, 'POST', `/api/undo/${id}`) : s.call('POST', `/api/undo/${id}`));
    const undone = await press(made.changeId);
    assert.equal(undone.status, 200, JSON.stringify(undone.json));
    assert.deepEqual(await listed(), []);
    const redone = await press(undone.json.changeId);
    assert.equal(redone.status, 200, JSON.stringify(redone.json));
    assert.deepEqual(await listed(), [made.id]);
  });
}

test('an operate token can still undo an ordinary change', async (t) => {
  const { s } = await world(t);
  const operate = await s.makeToken('operate');
  const changed = await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  const id = changed.headers.get('x-change-id');
  assert.ok(id, 'the preference was not recorded');
  const stored = () => s.db.prepare("SELECT count(*) AS n FROM prefs WHERE key='mode'").get() as { n: number };
  assert.equal(stored().n, 1);
  const r = await s.withToken(operate, 'POST', `/api/undo/${id}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(stored().n, 0);
});

test('a read token is refused by the guard before the undo is looked at', async (t) => {
  const { s, listed, add } = await world(t);
  const made = await add();
  const read = await s.makeToken('read');
  const r = await s.withToken(read, 'POST', `/api/undo/${made.changeId}`);
  assert.equal(r.status, 403);
  assert.equal(r.json.needs_scope, 'operate');
  assert.equal(r.json.token_scope, 'read');
  assert.equal(r.json.code, undefined);
  assert.deepEqual(await listed(), [made.id]);
});

test('an operate token on a provider key is told that AI providers need a full token', async (t) => {
  const { s, add } = await world(t);
  const made = await add();
  const operate = await s.makeToken('operate');
  const r = await s.withToken(operate, 'PUT', `/api/providers/${made.id}/key`, { api_key: 'not-a-real-key' });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.ok(r.json.error.includes('Changing the password, access tokens, backups, settings and AI providers needs a "full" token.'), r.json.error);
  assert.equal(r.json.needs_scope, 'full');
  assert.equal(r.json.token_scope, 'operate');
});

test('a call from inside the server gives no level and works as before, and the log holds no level', async (t) => {
  const { s, listed, add } = await world(t);
  const made = await add();
  const done = undo(s.db, made.changeId);
  assert.deepEqual(await listed(), []);
  const row = s.db.prepare('SELECT * FROM changes WHERE id=?').get(done.changeId) as Record<string, unknown>;
  assert.equal('scope' in row, false);
  // An ordinary table does not ask for a level at all.
  const other = record(s.db, { actor: 'owner', via: 'login', table: 'prefs', rowId: 'owner', before: { mode: 'simple' }, after: {} });
  assert.equal(undo(s.db, other, { actor: 'token', via: 'x (operate token)', scope: 'operate' }).table, 'prefs');
});
