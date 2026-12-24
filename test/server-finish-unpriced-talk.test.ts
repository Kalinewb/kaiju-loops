// Finishing the setup while an idea is queued says "Nothing was spent" only when no earlier round did any work: a
// provider without prices reports tokens and no cost, and that work was paid for.
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import { words } from '../shared/words.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

/** A logged-in owner, a ready machine with a working AI provider, and one draft that can be finished. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  const machineId = joinMachine(s.db, 'Laptop').machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  assert.equal((await s.call('PATCH', `/api/projects/${id}`, { repo_url: 'https://github.com/someone/thing', name: 'Recipe box' })).status, 200);
  const send = async (idea: string) => {
    const r = await s.call('POST', `/api/projects/${id}/start-talk`, { idea });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  /** A computer takes the queued round, reports a run without a price, and answers. */
  const answerUnpriced = (tokens: number) => {
    const job = claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
    storeEvents(ctx, machineId, job.id, [{
      id: randomUUID(), kind: 'model_run',
      data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: null, cost_estimated: false, tokens_in: tokens, tokens_out: tokens, tokens_cache: null, state: 'ok' },
    }]);
    finishWork(ctx, machineId, job.id, { result: { outcome: 'ok', answer: { questions: [], summary: { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] } } } });
  };
  const note = async () => {
    const r = await s.call('POST', `/api/projects/${id}/finish`, {});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.note;
  };
  return { s, id, send, answerUnpriced, note };
}

test("an earlier round that did work without a price, then an idea still queued: not 'Nothing was spent'", async (t) => {
  const w = await world(t);
  await w.send('A place for my recipes');
  w.answerUnpriced(500);
  await w.send('A place for my books');
  const note = await w.note();
  assert.deepEqual(note, words('start_talk_not_asked', { spent: true }));
  assert.doesNotMatch(note.plain, /Nothing was spent/);
});

test('a first idea that never ran still says nothing was spent', async (t) => {
  const w = await world(t);
  await w.send('A place for my recipes');
  assert.match((await w.note()).plain, /Nothing was spent\./);
});

test('a run without a price and without tokens does not count as spent', async (t) => {
  const w = await world(t);
  await w.send('A place for my recipes');
  w.answerUnpriced(0);
  await w.send('A place for my books');
  assert.match((await w.note()).plain, /Nothing was spent\./);
});
