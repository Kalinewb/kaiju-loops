// GET and PUT /api/providers/:id/models: the owner lists an OpenAI-compatible provider's models, each with a strength,
// with Undo. The list decides which model a job for a person on that provider names.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { words } from '../shared/words.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const PATH = '/api/providers/pv1/models';
const LIST = [{ id: 'local-small', tier: 'small' }, { id: 'local-std', tier: 'standard' }];
const FILLED = LIST.map((m) => ({ ...m, label: m.id }));

async function world(t: TestContext, o: { kind?: string; models?: string } = {}) {
  const s = setup(); t.after(s.close);
  await s.login();
  s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES ('pv1',?,'Provider',?,0)").run(o.kind ?? 'openai-compat', o.models ?? '[]');
  const put = (models: unknown, path = PATH) => s.call('PUT', path, { models });
  const list = async () => (await s.call('GET', PATH)).json.models;
  const stored = () => (s.db.prepare("SELECT models FROM providers WHERE id='pv1'").get() as { models: string }).models;
  const lines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  return { s, put, list, stored, lines };
}

function refused(r: { status: number; json: any }, status: number, code: Parameters<typeof words>[0]) {
  assert.equal(r.status, status, JSON.stringify(r.json));
  assert.equal(r.json.code, code);
  assert.equal(r.json.error, words(code).plain);
  assert.equal(r.json.tech, words(code).tech);
}

test('a saved list is read back in order, a missing label filled by the id and the texts trimmed', async (t) => {
  const { s, put, list, lines } = await world(t);
  const seen: unknown[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { seen.push(m); return publish(m); };
  const sent = [{ id: ' b ', tier: 'strong', label: '  Big one  ' }, { id: 'a', tier: 'small', label: '  ' }];
  const want = [{ id: 'b', tier: 'strong', label: 'Big one' }, { id: 'a', tier: 'small', label: 'a' }];
  const r = await put(sent);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.models, want);
  assert.deepEqual(r.json.note, words('provider_models_saved'));
  assert.equal(r.json.note.plain, 'Models saved.');
  assert.equal(r.headers.get('x-change-id'), r.json.changeId);
  assert.deepEqual(await list(), want);
  assert.deepEqual(seen, [{ topic: 'loops' }]);
  assert.equal(lines(), 1);
});

test('Undo puts the empty list back, and undoing the Undo gives the list back', async (t) => {
  const { s, put, list, stored } = await world(t);
  const r = await put(LIST);
  const undone = await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.equal(undone.status, 200, JSON.stringify(undone.json));
  assert.deepEqual(await list(), []);
  assert.equal(stored(), '[]');
  const again = await s.call('POST', `/api/undo/${undone.json.changeId}`);
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.deepEqual(await list(), FILLED);
});

test('an empty list is allowed, and Undo of it brings the models back', async (t) => {
  const { s, put, list } = await world(t);
  await put(LIST);
  const r = await put([]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(await list(), []);
  await s.call('POST', `/api/undo/${r.json.changeId}`);
  assert.deepEqual(await list(), FILLED);
});

test('Undo is refused when the provider is gone', async (t) => {
  const { s, put, lines } = await world(t);
  const r = await put(LIST);
  s.db.prepare('DELETE FROM providers').run();
  refused(await s.call('POST', `/api/undo/${r.json.changeId}`), 409, 'restore_need_gone');
  assert.equal(lines(), 1);
});

test('a bad list is refused with both wordings, and nothing is stored or logged', async (t) => {
  const { s, put, stored, lines } = await world(t);
  const good = { id: 'ok', tier: 'small' };
  const bad: unknown[] = [
    undefined, 'local-std', {}, [null], ['local-std'],
    Array.from({ length: 21 }, (_, i) => ({ id: `m${i}`, tier: 'small' })),
    [good, { id: '   ', tier: 'small' }], [{ tier: 'small' }], [{ id: 'a'.repeat(201), tier: 'small' }],
    [{ id: 'two\nlines', tier: 'small' }],
    [good, { id: 'a', tier: 'huge' }], [{ id: 'a' }],
    [good, { id: ' ok ', tier: 'strong' }],
    [{ id: 'a', tier: 'small', label: 'x'.repeat(61) }], [{ id: 'a', tier: 'small', label: 'two\nlines' }], [{ id: 'a', tier: 'small', label: 7 }],
  ];
  for (const models of bad) refused(await put(models), 400, 'provider_models_bad');
  assert.equal(words('provider_models_bad').plain, 'Each model needs a name and a strength (Lighter, Standard or Stronger), and a name only once. Nothing was changed.');
  assert.equal(stored(), '[]');
  assert.equal(lines(), 0);
  assert.equal((await s.call('GET', PATH)).status, 200);
});

test('the longest allowed list is taken, and can be saved again as it was read', async (t) => {
  const { put, list, lines } = await world(t);
  const most = Array.from({ length: 20 }, (_, i) => ({ id: `${i}-`.padEnd(200, 'm'), tier: 'standard' }));
  assert.equal((await put(most)).status, 200);
  const again = await put(await list());
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.changeId, null);
  assert.equal(lines(), 1);
});

test('a provider of another kind takes no list, and an unknown one is not found', async (t) => {
  const { s, put, stored, lines } = await world(t, { kind: 'claude-code' });
  refused(await put(LIST), 409, 'provider_models_not_needed');
  refused(await put(LIST, '/api/providers/nobody/models'), 404, 'provider_key_no_provider');
  refused(await s.call('GET', '/api/providers/nobody/models'), 404, 'provider_key_no_provider');
  assert.equal(stored(), '[]');
  assert.equal(lines(), 0);
});

test('the same list twice leaves one undo line', async (t) => {
  const { put, lines } = await world(t);
  await put(LIST);
  const r = await put(FILLED);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.changeId, null);
  assert.equal(r.headers.get('x-change-id'), null);
  assert.deepEqual(r.json.models, FILLED);
  assert.deepEqual(r.json.note, words('provider_models_same'));
  assert.equal(lines(), 1);
});

test('a damaged stored list reads as empty, and can be replaced', async (t) => {
  for (const models of ['"text"', '{"id":"a"}', '[null,7,{"id":"a"}]']) {
    const { put, list } = await world(t, { models });
    assert.deepEqual(await list(), [], models);
    assert.equal((await put(LIST)).status, 200);
    assert.deepEqual(await list(), FILLED);
  }
});

test('a job for a person of standard strength names the model saved through the route', async (t) => {
  const { s, put } = await world(t);
  assert.equal((await put(LIST)).status, 200);
  const ctx = makeCtx(s.db, clock(Date.now()), s.dir);
  const machineId = joinMachine(s.db).machine_id;
  seedProject(s.db, machineId, { repoUrl: null, checks: [{ cmd: 'true', expect: 'exit0' }] });
  s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id, model_tier) VALUES ('e1','p1','engineer','Engineer','pv1','standard')").run();
  s.db.prepare("UPDATE tasks SET assignee_person_id='e1'").run();
  const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  assert.equal(job.payload.kind, 'build');
  assert.equal((job.payload as { role: { model: string } }).role.model, 'local-std');
});

test('an operate token may save the list, and a read token may only read it', async (t) => {
  const { s, stored } = await world(t);
  const read = await s.makeToken('read');
  const operate = await s.makeToken('operate');
  assert.equal((await s.withToken(read, 'PUT', PATH, { models: LIST })).status, 403);
  assert.equal((await s.withToken(read, 'GET', PATH)).status, 200);
  assert.equal(stored(), '[]');
  const r = await s.withToken(operate, 'PUT', PATH, { models: LIST });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await s.withToken(operate, 'POST', `/api/undo/${r.json.changeId}`)).status, 200);
  assert.equal(stored(), '[]');
});
