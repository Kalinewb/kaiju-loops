// A person's exact model belongs to their AI provider: another provider takes it away unless it lists the same model, in
// the same change, so one Undo brings both back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPayload } from '../server/engine/payload.ts';
import type { BuildPayload } from '../shared/runner-api.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, seedProject } from './helpers/engine.ts';

type T = { after: (f: () => void) => void };

async function world(t: T) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  seedProject(s.db, joinMachine(s.db).machine_id);
  const provider = (id: string, models: string) =>
    s.db.prepare("INSERT INTO providers (id, kind, name, models, created_at) VALUES (?,'openai-compat',?,?,1)").run(id, id, models);
  provider('old', JSON.stringify([{ id: 'old-model', tier: 'standard' }]));
  provider('new', JSON.stringify([{ id: 'new-model', tier: 'standard' }]));
  provider('same', JSON.stringify([{ id: 'other', tier: 'standard' }, { id: 'old-model', tier: 'strong' }]));
  provider('empty', '[]');
  provider('notalist', '{"id":"old-model"}');
  s.db.prepare("INSERT INTO people (id, project_id, template, name, job_line, provider_id, model_id) VALUES ('ada','p1','engineer','Ada','Builds','old','old-model')").run();
  s.hub.subscribe((e) => seen.push(e.message));
  const lines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  const row = () => ({ ...s.db.prepare("SELECT provider_id, model_id FROM people WHERE id='ada'").get() });
  const patch = (body: object) => s.call('PATCH', '/api/people/ada', body);
  const undo = (id: string) => s.call('POST', `/api/undo/${id}`, {});
  return { ...s, seen, lines, row, patch, undo };
}

test('another provider clears the exact model, in one change with one message', async (t) => {
  const w = await world(t);
  const n = w.lines();
  const res = await w.patch({ provider_id: 'new' });
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.providerId, res.json.modelId], ['new', null]);
  assert.deepEqual(w.row(), { provider_id: 'new', model_id: null });
  assert.equal(w.lines(), n + 1);
  assert.deepEqual(w.seen, [{ topic: 'loops' }]);
});

test('one Undo brings back the provider and the model, and Undo of that clears it again', async (t) => {
  const w = await world(t);
  const changed = await w.patch({ provider_id: 'new' });
  const back = await w.undo(changed.headers.get('x-change-id')!);
  assert.equal(back.status, 200);
  assert.deepEqual(w.row(), { provider_id: 'old', model_id: 'old-model' });
  const again = await w.undo(back.headers.get('x-change-id') ?? back.json.changeId);
  assert.equal(again.status, 200);
  assert.deepEqual(w.row(), { provider_id: 'new', model_id: null });
});

test('a model sent with the provider is stored', async (t) => {
  const w = await world(t);
  const res = await w.patch({ provider_id: 'new', model_id: 'chosen' });
  assert.equal(res.json.modelId, 'chosen');
  assert.deepEqual(w.row(), { provider_id: 'new', model_id: 'chosen' });
});

test('a provider that lists the same model keeps it', async (t) => {
  const w = await world(t);
  await w.patch({ provider_id: 'same' });
  assert.deepEqual(w.row(), { provider_id: 'same', model_id: 'old-model' });
});

for (const id of ['empty', 'notalist']) {
  test(`a provider whose list is ${id} clears the model`, async (t) => {
    const w = await world(t);
    await w.patch({ provider_id: id });
    assert.deepEqual(w.row(), { provider_id: id, model_id: null });
  });
}

test('the same provider, the name and the strength keep the model', async (t) => {
  const w = await world(t);
  const n = w.lines();
  await w.patch({ provider_id: 'old' });
  assert.equal(w.lines(), n);
  assert.deepEqual(w.seen, []);
  await w.patch({ name: 'Ada L' });
  await w.patch({ model_tier: 'strong' });
  assert.deepEqual(w.row(), { provider_id: 'old', model_id: 'old-model' });
});

test('going back to no provider clears the model', async (t) => {
  const w = await world(t);
  const res = await w.patch({ provider_id: null });
  assert.equal(res.status, 200);
  assert.deepEqual(w.row(), { provider_id: null, model_id: null });
});

test('the next build asks the new provider for its own model', async (t) => {
  const w = await world(t);
  w.db.prepare("UPDATE tasks SET assignee_person_id='ada'").run();
  w.db.prepare("INSERT INTO attempts (id, task_id, n, started_at, head_sha, base_sha) VALUES ('a1','N-1',1,?,'abc','def')").run(clock().now);
  const model = () => (buildPayload(w.db, 'build', 'N-1', 'a1') as BuildPayload).role.model;
  assert.equal(model(), 'old-model');
  await w.patch({ provider_id: 'new' });
  assert.equal(model(), 'new-model');
});
