// A reading that still waits is taken away when the project's address, main branch or computer changes, also by Undo,
// so nothing is paid for code the project no longer points at. A taken one goes on and its cost counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork, storeEvents } from '../server/engine/report.ts';
import type { ReadPayload } from '../shared/runner-api.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const ADDRESS = 'https://example.com/me/recipes.git';
const OTHER = 'https://example.com/me/other.git';

/** A logged-in owner, a ready machine with a working AI provider, and a draft project with an address. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const ready = (name?: string) => {
    const machine = joinMachine(s.db, name).machine_id;
    s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine);
    s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine);
    return machine;
  };
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  const machineId = ready();
  const added = await s.call('POST', '/api/projects', { repo_url: ADDRESS });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const id = added.json.id as string;
  const ask = async () => {
    const r = await s.call('POST', `/api/projects/${id}/read`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  };
  const change = async (values: Record<string, unknown>) => {
    const r = await s.call('PATCH', `/api/projects/${id}`, values);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.headers.get('x-change-id')!;
  };
  const undo = async (changeId: string) => {
    const r = await s.call('POST', `/api/undo/${changeId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.headers.get('x-change-id')!;
  };
  const view = async () => (await s.call('GET', `/api/projects/${id}/read`)).json;
  const jobs = () => all<{ id: string; state: string; payload: string }>(s.db, 'SELECT id, state, payload FROM jobs ORDER BY rowid');
  const claim = (machine = machineId) => claimWork(ctx, machine, { free_engineer_slots: 1, free_test_slots: 1 });
  return { s, ctx, machineId, id, ready, ask, change, undo, view, jobs, claim };
}

const NONE = { state: 'none', found: null, failure: null, cost_usd: 0 };

test('a queued reading is gone after a change of address, main branch or computer', async (t) => {
  for (const what of ['repo_url', 'main_branch', 'machine_id']) {
    const w = await world(t);
    await w.ask();
    const other = w.ready('Server');
    await w.change({ [what]: what === 'repo_url' ? OTHER : what === 'main_branch' ? 'trunk' : other });
    assert.deepEqual(w.jobs(), [], what);
    assert.equal(w.claim(), null, what);
    assert.equal(w.claim(other), null, what);
    assert.deepEqual(await w.view(), NONE, what);
  }
});

test('a changed name or stage, and the same address sent again, leave it waiting and it is handed out', async (t) => {
  const w = await world(t);
  await w.ask();
  const before = w.jobs();
  await w.change({ name: 'Recipe box' });
  await w.change({ stage: 'maintained' });
  await w.change({ repo_url: ADDRESS, main_branch: 'main' });
  assert.deepEqual(w.jobs(), before);
  assert.equal(w.claim()!.id, before[0].id);
});

test('naming the computer it waits for, or naming none, keeps it', async (t) => {
  const w = await world(t);
  await w.ask();
  const before = w.jobs();
  await w.change({ machine_id: w.machineId });
  assert.deepEqual(w.jobs(), before);
  await w.change({ machine_id: null });
  assert.deepEqual(w.jobs(), before);
  assert.equal(w.claim()!.id, before[0].id);
});

test('Undo of a change, and Undo of the Undo, take away a reading asked for what the project no longer has', async (t) => {
  const w = await world(t);
  const changed = await w.change({ repo_url: OTHER });
  await w.ask();
  const redo = await w.undo(changed);
  assert.deepEqual(w.jobs(), []);
  assert.deepEqual(await w.view(), NONE);

  await w.ask(); // for the first address again
  await w.undo(redo);
  assert.deepEqual(w.jobs(), []);
});

test('a reading a computer has taken goes on and its cost counts', async (t) => {
  const w = await world(t);
  await w.ask();
  const job = w.claim()!;
  await w.change({ repo_url: OTHER });
  assert.deepEqual(w.jobs().map((j) => [j.id, j.state]), [[job.id, 'leased']]);
  storeEvents(w.ctx, w.machineId, job.id, [{
    id: randomUUID(), kind: 'model_run',
    data: { role: 'pm', provider_kind: 'claude-code', model_id: 'm-small', effort: 'low', started_at: 1, ended_at: 2, cost_usd: 0.02, cost_estimated: false, tokens_in: 1, tokens_out: 1, tokens_cache: null, state: 'ok' },
  }]);
  finishWork(w.ctx, w.machineId, job.id, { result: { outcome: 'ok', answer: {} } });
  assert.deepEqual(await w.view(), { ...NONE, cost_usd: 0.02 });
  // The ended one stays also after a further change.
  await w.change({ main_branch: 'trunk' });
  assert.deepEqual(w.jobs().map((j) => j.id), [job.id]);
});

test("a queued round of the start talk, and another project's reading, stay", async (t) => {
  const w = await world(t);
  const other = (await w.s.call('POST', '/api/projects', { repo_url: ADDRESS })).json.id as string;
  assert.equal((await w.s.call('POST', `/api/projects/${other}/read`)).status, 200);
  const talk = await w.s.call('POST', `/api/projects/${w.id}/start-talk`, { idea: 'An app for my recipes.' });
  assert.equal(talk.status, 200, JSON.stringify(talk.json));
  const before = w.jobs();
  assert.equal(before.length, 2);
  await w.ask();
  await w.change({ repo_url: OTHER, main_branch: 'trunk' });
  assert.deepEqual(w.jobs(), before);
});

test('asking again after the change makes one job, for the new address', async (t) => {
  const w = await world(t);
  await w.ask();
  await w.change({ repo_url: OTHER });
  await w.ask();
  assert.deepEqual(w.jobs().map((j) => [j.state, (JSON.parse(j.payload) as ReadPayload).project.repo_url]), [['queued', OTHER]]);
});
